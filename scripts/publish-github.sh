#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
REPO="${GITHUB_REPO:-Eve-xiangyang/sessionpack}"
cd "$ROOT"

if ! command -v gh >/dev/null 2>&1; then
  echo "缺少 GitHub CLI：brew install gh" >&2
  exit 2
fi
if ! command -v ssh >/dev/null 2>&1; then
  echo "缺少 ssh" >&2
  exit 2
fi
DIRTY="$(git status --porcelain | grep -v '^?? scripts/publish-github.sh$' || true)"
if [ -n "$DIRTY" ]; then
  echo "工作区有未提交改动，请先 review 并提交，再运行本脚本。" >&2
  printf '%s\n' "$DIRTY" >&2
  exit 2
fi

SSH_RESULT="$(ssh -T git@github.com 2>&1 || true)"
case "$SSH_RESULT" in
  *"successfully authenticated"*) ;;
  *)
    echo "GitHub SSH 未通过：" >&2
    echo "$SSH_RESULT" >&2
    echo "请先确保公钥已添加到 GitHub，并执行 ssh-add --apple-use-keychain ~/.ssh/id_ed25519" >&2
    exit 2
    ;;
esac

if ! gh auth status >/dev/null 2>&1; then
  if [ -z "${GH_TOKEN:-}" ]; then
    printf 'GitHub Classic Token（输入不会显示）: ' >&2
    IFS= read -r -s GH_TOKEN
    printf '\n' >&2
  fi
  printf '%s' "$GH_TOKEN" | gh auth login --with-token
  unset GH_TOKEN
fi

gh auth status
gh config set git_protocol ssh -h github.com

if gh repo view "$REPO" >/dev/null 2>&1; then
  echo "仓库已存在：$REPO"
  if git remote get-url origin >/dev/null 2>&1; then
    git remote set-url origin "git@github.com:${REPO}.git"
  else
    git remote add origin "git@github.com:${REPO}.git"
  fi
  git push -u origin main
else
  gh repo create "$REPO" --public --source="$ROOT" --remote=origin --push
fi

echo "已上传：https://github.com/${REPO}"
echo "下一步发布：git tag v0.2.0 && git push origin v0.2.0"
