# usage: cf.sh METHOD PATH [json]; {A} in PATH is the account id. Never prints the token.
set -euo pipefail; cd "$(dirname "$0")/.."
T=$(npx wrangler auth token --profile draven --json 2>/dev/null | jq -r '.token')
[ -s .state/account ] || curl -sS https://api.cloudflare.com/client/v4/accounts -H @- <<<"Authorization: Bearer $T" | jq -er '.result[0].id' > .state/account
A=$(cat .state/account)
curl -sS -X "$1" "https://api.cloudflare.com/client/v4${2//\{A\}/$A}" -H @- ${3:+--json "$3"} <<<"Authorization: Bearer $T"
