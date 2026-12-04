#!/bin/sh
# FunctionWeb 构建：把运行时所需文件复制到 dist/（零依赖，不跑 npm install）。
set -e
cd "$(dirname "$0")"

rm -rf dist
mkdir -p dist

cp index.html server.js run.sh package.json dist/
[ -d analytics ] && cp -R analytics dist/
[ -d assets ] && cp -R assets dist/

# 根级媒体资源（图标/图片/视频）
for f in *.png *.jpg *.jpeg *.svg *.ico *.webp *.gif *.mp4 *.webm; do
  [ -f "$f" ] && cp "$f" dist/ 2>/dev/null || true
done

# 安全确认：不打包任何含密钥的文件
if grep -rlE 'ark-[0-9a-f]{12,}|sk-[A-Za-z0-9]{12,}' dist --include='*.js' --include='*.html' 2>/dev/null | grep -v .snap; then
  echo "BUILD BLOCKED: 发现疑似明文密钥" >&2
  exit 1
fi

echo "build ok: $(find dist -type f | wc -l | tr -d ' ') files"
