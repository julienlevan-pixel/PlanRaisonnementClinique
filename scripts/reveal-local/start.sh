#!/usr/bin/env bash
# Start only a new disposable stack. Save its local settings outside the checkout.
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
dir=$(mktemp -d /tmp/prc-reveal.XXXXXXXX)
id=prc-reveal-${dir##*.}
db=prc_load_$(openssl rand -hex 12)_test
password=$(openssl rand -hex 24)
jwt=$(openssl rand -hex 32)
d=(docker --host=unix:///var/run/docker.sock)
if test -f "$root/.local-reveal-fixture-path"; then echo "An existing local fixture must be stopped first." >&2; exit 1; fi
node --input-type=module - "$dir" <<'JS'
import {generateKeyPairSync} from "node:crypto";
import {writeFileSync} from "node:fs";
const dir=process.argv[2];
const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"P-256"});
writeFileSync(dir+"/signing.pem",privateKey.export({type:"pkcs8",format:"pem"}));
writeFileSync(dir+"/jwks.json",JSON.stringify({keys:[{...publicKey.export({format:"jwk"}),kid:"prc-local",alg:"ES256",use:"sig"}]}));
JS
echo "$dir" > "$root/.local-reveal-fixture-path"
"${d[@]}" network create "$id" >/dev/null
"${d[@]}" run -d --network "$id" --network-alias db --name "$id-db" -p 127.0.0.1::5432 \
 -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB="$db" postgres:17-alpine -c wal_level=logical -c track_commit_timestamp=on >/dev/null
for i in {1..60}; do "${d[@]}" exec "$id-db" pg_isready -h 127.0.0.1 -U postgres -d "$db" >/dev/null 2>&1 && break; sleep 1; done
sql=("${d[@]}" exec -i "$id-db" psql -v ON_ERROR_STOP=1 -U postgres -d "$db")
"${sql[@]}" <<'SQL'
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
CREATE ROLE supabase_realtime_admin;
CREATE SCHEMA _realtime;
CREATE SCHEMA realtime AUTHORIZATION supabase_realtime_admin;
CREATE SCHEMA auth;
SQL
"${d[@]}" run -d --network "$id" --network-alias realtime --name "$id-rt" -p 127.0.0.1::4000 \
 -e PORT=4000 -e DB_HOST=db -e DB_PORT=5432 -e DB_USER=postgres -e DB_PASSWORD="$password" -e DB_NAME="$db" \
 -e DB_ENC_KEY="$(openssl rand -hex 8)" -e DB_AFTER_CONNECT_QUERY='SET search_path TO _realtime' \
 -e METRICS_JWT_SECRET="$(openssl rand -hex 32)" -e API_JWT_JWKS="$(cat "$dir/jwks.json")" -e API_JWT_SECRET="$jwt" -e SECRET_KEY_BASE="$(openssl rand -hex 48)" -e ERL_AFLAGS='+S 2:2 -proto_dist inet_tcp' \
 -e RLIMIT_NOFILE=1024 -e DNS_NODES="''" -e APP_NAME=realtime -e SEED_SELF_HOST=true \
 supabase/realtime:v2.78.5 >/dev/null
for i in {1..60}; do
  test "$("${d[@]}" inspect -f "{{.State.Running}}" "$id-rt")" = true || exit 1
  if [ "$("${sql[@]}" -Atc "SELECT to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NOT NULL")" = t ]; then break; fi
  sleep 1
done
"${sql[@]}" -c "UPDATE _realtime.tenants SET private_only=true, max_concurrent_users=600,max_joins_per_second=500,max_events_per_second=1000 WHERE external_id='realtime-dev'"
dbport=$("${d[@]}" port "$id-db" 5432 | cut -d: -f2)
rtport=$("${d[@]}" port "$id-rt" 4000 | cut -d: -f2)
node "$root/scripts/reveal-local/gateway.mjs" "$rtport" "$dir/port" >"$dir/gateway.log" 2>&1 &
gateway=$!
for i in {1..50}; do test -s "$dir/port" && break; sleep .1; done
port=$(cat "$dir/port")
cat > "$dir/env" <<VARS
export PRC_TEST_DATABASE_URL=postgresql://postgres:$password@127.0.0.1:$dbport/$db
export DATABASE_URL=postgresql://postgres:$password@127.0.0.1:$dbport/$db
export MIGRATION_DATABASE_URL=postgresql://postgres:$password@127.0.0.1:$dbport/$db
export PRC_REVEAL_URL=http://127.0.0.1:$port
export PRC_REVEAL_KID=prc-local
export PRC_REVEAL_ES256_PEM=\$(cat '$dir/signing.pem')
export PRC_FIXTURE_ID=$id
export PRC_FIXTURE_GATEWAY_PID=$gateway
export NODE_USE_ENV_PROXY=0
VARS
source "$dir/env"
export PRC_REVEAL_PUBLIC_KEY=$(PRC_FIXTURE_JWT="$jwt" node --input-type=module -e 'import {createHmac} from "node:crypto"; const p=x=>Buffer.from(JSON.stringify(x)).toString("base64url"); const b=p({alg:"HS256",typ:"JWT"})+"."+p({role:"anon",exp:Math.floor(Date.now()/1000)+7200});console.log(b+"."+createHmac("sha256",process.env.PRC_FIXTURE_JWT).update(b).digest("base64url"))')
echo "export PRC_REVEAL_PUBLIC_KEY=$PRC_REVEAL_PUBLIC_KEY" >> "$dir/env"
cd "$root/lib/prc-backend"
node --import tsx src/scripts/migrate.ts
"${sql[@]}" < optional-migrations/001_private_reveal.sql
echo "Local fixture ready. Settings in $dir/env"
