#!/bin/bash
# MaliEase Write 原型一键启动脚本（macOS）
# 双击本文件，会启动本地 HTTP 服务并自动打开浏览器。
# 这样视频通过 http:// 加载，可正常播放；关闭终端窗口即停止服务。
cd "$(dirname "$0")"

PORT=4173
while lsof -ti:"$PORT" >/dev/null 2>&1; do
  PORT=$((PORT + 1))
done

echo "========================================"
echo " MaliEase Write（马良轻松写）原型预览"
echo " 服务地址：http://localhost:$PORT/"
echo " 关闭此窗口即可停止服务"
echo "========================================"

(sleep 1 && open "http://localhost:$PORT/") &
python3 -m http.server "$PORT"
