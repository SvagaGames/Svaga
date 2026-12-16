#!/usr/bin/env bash
# Загружает постоянный ключ подписи Svaga в секреты GitHub-репозиториев, чтобы все сборки
# GitHub Actions подписывались одним ключом (иначе обновления не ставятся поверх старой версии).
# Без параметров — сразу во все приложения Svaga Games. Один репозиторий: REPO=SvagaGames/Svaga-Life bash github-key.sh
# Нужен токен GitHub с правом "Secrets: Read and write" на эти репозитории (вводится скрыто, нигде не сохраняется).
set -euo pipefail
REPOS="${REPO:-SvagaGames/svaga-archive SvagaGames/svaga-emulator SvagaGames/Svaga-Life SvagaGames/Svaga-Studio SvagaGames/Svaga-Legend-of-Four-Worlds}"
DIR="${SVAGA_KEYS:-/home/garik/svaga/svaga-keys}"
PROPS="$DIR/keystore.properties"
[ -f "$PROPS" ] || { echo "Нет $PROPS — сначала выполни setup-signing.sh"; exit 1; }
JKS="$DIR/svaga.jks"
[ -f "$JKS" ] || { echo "Нет $JKS"; exit 1; }

command -v python3 >/dev/null || apt-get install -y -qq python3 >/dev/null
python3 -c "import nacl" 2>/dev/null || { echo "==> Ставлю python3-nacl"; apt-get install -y -qq python3-nacl >/dev/null; }

read -rsp "GitHub токен (ввод скрыт): " TOKEN; echo
[ -n "$TOKEN" ] || { echo "Пустой токен, отмена."; exit 1; }

for REPO in $REPOS; do
echo "==> $REPO"
TOKEN="$TOKEN" REPO="$REPO" JKS="$JKS" PROPS="$PROPS" python3 - <<'PY'
import base64, json, os, urllib.request
from nacl import encoding, public

repo, token = os.environ["REPO"], os.environ["TOKEN"]
props = dict(l.split("=", 1) for l in open(os.environ["PROPS"]).read().splitlines() if "=" in l)

def api(method, path, body=None):
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}{path}",
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"},
    )
    with urllib.request.urlopen(req) as r:
        t = r.read()
        return json.loads(t) if t else {}

try:
    key = api("GET", "/actions/secrets/public-key")
except Exception as e:
    raise SystemExit(f"GitHub не принял токен: {e}. Нужен доступ Secrets: Read and write к {repo}.")
box = public.SealedBox(public.PublicKey(key["key"].encode(), encoding.Base64Encoder()))

secrets = {
    "SVAGA_KEYSTORE_B64": base64.b64encode(open(os.environ["JKS"], "rb").read()).decode(),
    "SVAGA_STORE_PASSWORD": props["storePassword"].strip(),
    "SVAGA_KEY_ALIAS": props["keyAlias"].strip(),
    "SVAGA_KEY_PASSWORD": props["keyPassword"].strip(),
}
for name, value in secrets.items():
    enc = base64.b64encode(box.encrypt(value.encode())).decode()
    api("PUT", f"/actions/secrets/{name}", {"encrypted_value": enc, "key_id": key["key_id"]})
    print("ok  ", name)
print("Готово:", repo)
PY
done
echo "Все репозитории получили ключ. Следующие сборки на GitHub будут подписаны постоянным ключом."
