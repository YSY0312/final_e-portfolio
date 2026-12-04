#!/bin/sh
# FunctionWeb 启动入口：前台运行 Node 服务，监听平台注入的 PORT。
cd "$(dirname "$0")"
exec node server.js
