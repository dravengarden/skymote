//! What a sandbox may ask for. Everything here is written by hostile programs.

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Service { Npm, Git }

#[derive(PartialEq, Debug)]
pub struct Route { pub path: String, pub discovery: bool }

const DISCOVERY: &str = "info/refs?service=git-upload-pack";

/// One part of a path. Not `.` or `..`, and nothing that a server could read in another way.
fn plain(part: &str) -> bool {
    !part.is_empty() && part.len() <= 214 && !part.bytes().all(|b| b == b'.') && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
}

/// The request to send instead, or nothing if it is not allowed.
pub fn route(service: Service, method: &str, target: &str) -> Option<Route> {
    let path = target.strip_prefix('/')?;
    match service {
        Service::Npm => (method == "GET" && npm(path)).then(|| Route { path: target.into(), discovery: false }),
        Service::Git => {
            let mut parts = path.splitn(3, '/');
            let (owner, repo, rest) = (parts.next()?, parts.next()?, parts.next()?);
            let repo = repo.strip_suffix(".git").unwrap_or(repo);
            let discovery = match (method, rest) { ("GET", DISCOVERY) => true, ("POST", "git-upload-pack") => false, _ => return None };
            (plain(owner) && plain(repo)).then(|| Route { path: format!("/{owner}/{repo}.git/{rest}"), discovery })
        }
    }
}

/// `name`, `@scope/name` or `@scope%2fname`, and after it perhaps `/-/file.tgz`.
fn npm(path: &str) -> bool {
    let (name, file) = path.split_once("/-/").map_or((path, None), |(name, file)| (name, Some(file)));
    let name_is_good = match name.strip_prefix('@') {
        Some(scoped) => scoped.split_once('/').or_else(|| scoped.split_once("%2f")).or_else(|| scoped.split_once("%2F")).is_some_and(|(scope, name)| plain(scope) && plain(name) && name != "-"),
        None => plain(name) && name != "-",
    };
    name_is_good && file.is_none_or(|f| f.ends_with(".tgz") && plain(f))
}

/// After a rename GitHub answers git's first request with the new address. Only that is passed on, without the host.
pub fn renamed(location: &str) -> Option<String> {
    route(Service::Git, "GET", location.strip_prefix("https://github.com")?).filter(|r| r.discovery).map(|r| r.path)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn npm_reads_packages_only() {
        for good in ["/left-pad", "/@types%2fnode", "/@types%2Fnode", "/@types/node", "/npm/-/npm-11.18.0.tgz", "/@types/node/-/node-26.0.0.tgz", "/JSONStream", "/a.b_c~d"] { assert_eq!(route(Service::Npm, "GET", good).unwrap().path, good); }
        for bad in ["", "/", "left-pad", "//evil", "/-/whoami", "/-/npm/v1/tokens", "/-/v1/search?text=x", "/a/b", "/a/-/b", "/a/-/../b.tgz", "/a/-/b/c.tgz", "/a?x=1", "/a#b", "/a%2fb", "/@a%252fb", "/@a%2f..", "/@a/..", "/..", "/.", "/a/-/%2e%2e.tgz", "/@a", "/@a/b/c", "/a\\b", "/a b", "/é", "/@a/-/b.tgz",
            "http://evil/a", "/a/-/b.tgz?x", "/@/b", "/a/-/-/b.tgz"] { assert_eq!(route(Service::Npm, "GET", bad), None, "{bad}"); }
        for method in ["PUT", "POST", "DELETE", "HEAD", "get", "CONNECT"] { assert_eq!(route(Service::Npm, method, "/left-pad"), None); }
    }
    #[test]
    fn git_reads_only() {
        for (from, to) in [("/a/b/info/refs?service=git-upload-pack", "/a/b.git/info/refs?service=git-upload-pack"), ("/a/b.git/info/refs?service=git-upload-pack", "/a/b.git/info/refs?service=git-upload-pack")] { assert_eq!(route(Service::Git, "GET", from), Some(Route { path: to.into(), discovery: true })); }
        assert_eq!(route(Service::Git, "POST", "/a/b/git-upload-pack").unwrap().path, "/a/b.git/git-upload-pack");
        for (method, bad) in [("GET", "/a/b/info/refs?service=git-receive-pack"), ("POST", "/a/b/git-receive-pack"), ("GET", "/a/b/info/refs"), ("GET", "/a/b/info/refs?service=git-upload-pack&x"), ("POST", "/a/b/info/refs?service=git-upload-pack"), ("GET", "/a/b/git-upload-pack"),
            ("GET", "/a/../info/refs?service=git-upload-pack"), ("GET", "/a/.git/info/refs?service=git-upload-pack"), ("GET", "/a/...git/info/refs?service=git-upload-pack"), ("GET", "/a//info/refs?service=git-upload-pack"), ("GET", "/a/b/c/info/refs?service=git-upload-pack"), ("GET", "/a/b%2f/info/refs?service=git-upload-pack"), ("GET", "/a/b"), ("GET", "/a/b/archive/x.zip")] { assert_eq!(route(Service::Git, method, bad), None, "{bad}"); }
    }
    #[test]
    fn only_a_rename_on_github_is_followed() {
        assert_eq!(renamed("https://github.com/new/name.git/info/refs?service=git-upload-pack").unwrap(), "/new/name.git/info/refs?service=git-upload-pack");
        for bad in ["https://github.com.evil/a/b/info/refs?service=git-upload-pack", "http://github.com/a/b/info/refs?service=git-upload-pack", "https://github.com@evil/a/b/info/refs?service=git-upload-pack", "https://github.com/login", "/a/b/info/refs?service=git-upload-pack"] { assert_eq!(renamed(bad), None, "{bad}"); }
    }
}
