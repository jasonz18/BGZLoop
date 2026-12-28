#!/usr/bin/env bash
# BGZLoop 一键测试：webp 规范单测 + h264 单测 + 统一查看器 E2E + 组件 E2E + h264 播放器 E2E + 后台/前台切换 E2E + Vue 组件封装 E2E + 统一 BgzView E2E
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "[1/8] webp 帧包规范与转换器单测"
python3 tests/test_spec.py
echo "[2/8] h264 帧包规范与 pack_h264 单测"
python3 tests/test_h264_spec.py
echo "[3/8] 统一查看器 E2E（view.html：file://，.bgz 嗅探 / 重复载入 / 切换后备 / 暂停恢复 / view-video.html 旧链接跳转）"
node tests/test_view.mjs
echo "[4/8] 前端组件 E2E（Worker / 暂停恢复 / 切换后备 / 坏帧容错）"
node tests/test_demo.mjs
echo "[5/8] h264 播放器 E2E（view.html / BgVideo / <bg-video> / 循环两轮 / 错误分支 / 旧 magic 兼容）"
node tests/test_bgvideo.mjs
echo "[6/8] 后台/前台切换 E2E（visibilitychange 停表 / 回前台续播 / 无 resync 风暴 / 无 visibility 时时钟补差）"
node tests/test_visibility.mjs
echo "[7/8] Vue 组件封装 E2E（BgLoopView webp / BgVideoView h264：ready / 播放 / prop 暂停恢复 / ref API / 错误分支）"
node tests/test_vue_views.mjs
echo "[8/8] 统一 Vue 组件 BgzView E2E（自动嗅探 webp/h264、codec/player 暴露、poster 占位、非法帧包 invalid-pack、ref 控制面）"
node tests/test_vue_auto_view.mjs
echo "ALL PASS"
