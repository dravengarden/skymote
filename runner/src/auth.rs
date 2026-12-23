//! Accepts only tokens that Cloudflare signed for our Worker and this machine.
use crate::config::TokenRules;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, jwk::JwkSet};
use serde::Deserialize;

/// A token is meant to live for minutes. One that claims more is not from the source we know.
const LONGEST_LIFE: u64 = 24 * 3600;

#[derive(Deserialize)]
struct Claims { iat: u64, exp: u64 }

pub fn check(rules: &TokenRules, header: Option<&str>) -> Result<(), String> {
    let token = header.and_then(|h| h.strip_prefix("Bearer ")).ok_or("no token")?;
    if token.len() > 8192 { return Err("too long".into()); }
    let kid = decode_header(token).map_err(|e| e.to_string())?.kid.ok_or("no key id")?;
    // Read each time: the file is small, and another service replaces it when keys change.
    let keys: JwkSet = serde_json::from_slice(&std::fs::read(&rules.keys_file).map_err(|e| format!("keys: {e}"))?).map_err(|e| format!("keys: {e}"))?;
    let key = DecodingKey::from_jwk(keys.find(&kid).ok_or("unknown key")?).map_err(|e| e.to_string())?;
    // The algorithm is fixed here and never taken from the token.
    let mut rule = Validation::new(Algorithm::ES256);
    rule.set_issuer(&[&rules.issuer]);
    rule.set_audience(&[&rules.audience]);
    rule.sub = Some(rules.subject.clone());
    rule.validate_nbf = true;
    rule.leeway = 30;
    rule.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    let claims = decode::<Claims>(token, &key, &rule).map_err(|e| e.to_string())?.claims;
    if claims.exp.saturating_sub(claims.iat) > LONGEST_LIFE { return Err("lives too long".into()); }
    Ok(())
}
