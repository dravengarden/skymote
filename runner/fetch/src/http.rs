//! The little of HTTP/1.1 that is needed, strict on both sides.
use std::io::{self, BufRead, Read, Write};

pub fn bad(why: &'static str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, why) }

/// Everything up to the empty line, or nothing if the connection ended before.
pub fn head(from: &mut impl BufRead, longest: u64) -> io::Result<Option<Vec<u8>>> {
    let (mut head, mut limited) = (Vec::new(), from.take(longest));
    loop {
        let start = head.len();
        if limited.read_until(b'\n', &mut head)? == 0 { return if head.is_empty() { Ok(None) } else { Err(bad("the head is cut off or too long")) }; }
        if head[start..] == *b"\r\n" { return Ok(Some(head)); }
        if !head.ends_with(b"\r\n") { return Err(bad("a line of the head does not end as it should")); }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Length { None, Known(u64), Chunked, UntilClose }

/// How long a body is. Whatever two programs could understand differently is an error.
pub fn length(headers: &[httparse::Header]) -> io::Result<Length> {
    let mut found = Length::None;
    for h in headers {
        let new = if h.name.eq_ignore_ascii_case("content-length") {
            if h.value.is_empty() || h.value.len() > 12 || !h.value.iter().all(u8::is_ascii_digit) { return Err(bad("wrong Content-Length")); }
            Length::Known(std::str::from_utf8(h.value).unwrap().parse().unwrap())
        } else if h.name.eq_ignore_ascii_case("transfer-encoding") {
            if !h.value.eq_ignore_ascii_case(b"chunked") { return Err(bad("unknown Transfer-Encoding")); }
            Length::Chunked
        } else { continue };
        if found != Length::None { return Err(bad("the length is given twice")); }
        found = new;
    }
    Ok(found)
}

pub fn value<'a>(headers: &'a [httparse::Header], name: &str) -> Option<&'a str> {
    headers.iter().find(|h| h.name.eq_ignore_ascii_case(name)).and_then(|h| std::str::from_utf8(h.value).ok()).filter(|v| v.bytes().all(|b| (32..127).contains(&b)))
}

/// Hand each piece of a body to `piece`. It returns only when the whole body has come; a body that breaks off is an error.
pub fn body(from: &mut impl BufRead, length: Length, mut piece: impl FnMut(&[u8]) -> io::Result<()>) -> io::Result<()> {
    let mut exactly = |from: &mut dyn BufRead, mut left: u64| -> io::Result<()> {
        while left > 0 {
            let data = from.fill_buf()?;
            if data.is_empty() { return Err(bad("the body is cut off")); }
            let n = data.len().min(left.min(1 << 30) as usize);
            piece(&data[..n])?;
            from.consume(n);
            left -= n as u64;
        }
        Ok(())
    };
    match length {
        Length::None => Ok(()),
        Length::Known(n) => exactly(from, n),
        Length::UntilClose => loop {
            let n = from.fill_buf()?.len();
            if n == 0 { return Ok(()); }
            exactly(from, n as u64)?;
        },
        Length::Chunked => loop {
            let line = line(from)?;
            let digits = line.split(|b| *b == b';').next().unwrap().trim_ascii_end();
            if digits.is_empty() || digits.len() > 8 || !digits.iter().all(u8::is_ascii_hexdigit) { return Err(bad("wrong chunk")); }
            let size = u64::from_str_radix(std::str::from_utf8(digits).unwrap(), 16).unwrap();
            if size == 0 {
                for _ in 0..32 { if self::line(from)?.is_empty() { return Ok(()); } } // trailers are left out
                return Err(bad("too many trailers"));
            }
            exactly(from, size)?;
            if !self::line(from)?.is_empty() { return Err(bad("wrong chunk")); }
        },
    }
}
fn line(from: &mut (impl BufRead + ?Sized)) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    from.take(1024).read_until(b'\n', &mut line)?;
    line.strip_suffix(b"\r\n").map(<[u8]>::to_vec).ok_or_else(|| bad("wrong chunk"))
}

pub fn chunk(to: &mut impl Write, data: &[u8]) -> io::Result<()> {
    write!(to, "{:x}\r\n", data.len())?;
    to.write_all(data)?;
    to.write_all(b"\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    fn read(text: &str, length: Length) -> io::Result<(Vec<u8>, usize)> {
        let (mut from, mut all) = (text.as_bytes(), Vec::new());
        body(&mut from, length, |p| { all.extend_from_slice(p); Ok(()) })?;
        Ok((all, from.len()))
    }
    fn length_of(head: &str) -> io::Result<Length> {
        let mut headers = [httparse::EMPTY_HEADER; 8];
        let mut request = httparse::Request::new(&mut headers);
        request.parse(head.as_bytes()).map_err(|_| bad("parse"))?;
        length(request.headers)
    }
    #[test]
    fn bodies_end_where_they_should() {
        assert_eq!(read("abcdef", Length::Known(3)).unwrap(), (b"abc".to_vec(), 3));
        assert_eq!(read("3;x=y\r\nabc\r\n0a\r\n0123456789\r\n0\r\nA: b\r\n\r\nnext", Length::Chunked).unwrap(), (b"abc0123456789".to_vec(), 4));
        for broken in ["", "3\r\nab", "3\r\nabc", "3\r\nabcd\r\n0\r\n\r\n", "0\r\n", "\r\n", "-1\r\n", "+3\r\nabc\r\n0\r\n\r\n", "0x3\r\nabc\r\n0\r\n\r\n", "3\nabc\r\n0\r\n\r\n", " 3\r\nabc\r\n0\r\n\r\n", "fffffffff\r\n"] { assert!(read(broken, Length::Chunked).is_err(), "{broken:?}"); }
        assert!(read("ab", Length::Known(3)).is_err());
    }
    #[test]
    fn an_unclear_length_is_refused() {
        assert_eq!(length_of("POST / HTTP/1.1\r\nTransfer-Encoding: Chunked\r\n\r\n").unwrap(), Length::Chunked);
        for bad in ["Content-Length: 3\r\nTransfer-Encoding: chunked", "Content-Length: 3\r\nContent-Length: 3", "Content-Length: +3", "Content-Length: 3, 3", "Transfer-Encoding: gzip, chunked", "Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked", "Content-Length:", "Content-Length : 3", "X: y\r\n Content-Length: 3"] {
            assert!(length_of(&format!("POST / HTTP/1.1\r\n{bad}\r\n\r\n")).is_err(), "{bad:?}");
        }
    }
    #[test]
    fn a_head_has_an_end() {
        assert_eq!(head(&mut "A\r\nB\r\n\r\nrest".as_bytes(), 100).unwrap().unwrap(), b"A\r\nB\r\n\r\n");
        assert!(head(&mut "".as_bytes(), 100).unwrap().is_none());
        for broken in ["A\r\nB", "A\nB\n\n", "A\r\n\n"] { assert!(head(&mut broken.as_bytes(), 100).is_err()); }
        assert!(head(&mut [b'a'; 200].as_slice(), 100).is_err());
    }
}
