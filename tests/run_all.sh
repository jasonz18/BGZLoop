#!/usr/bin/env bash
# BGZLoop 一键测试：规范单测 + 查看器 E2E + 组件 E2E + 报告构建
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "[1/4] 规范与转换器单测"
python3 tests/test_spec.py
echo "[2/4] 本地查看器 E2E（file://，重复载入 / 切换后备 / 暂停恢复）"
node tests/test_view.mjs
echo "[3/4] 前端组件 E2E（Worker / 暂停恢复 / 切换后备 / 坏帧容错）"
node tests/test_demo.mjs
echo "[4/4] 对比报告生成"
python3 report/build_report.py > /dev/null
echo "ALL PASS"
