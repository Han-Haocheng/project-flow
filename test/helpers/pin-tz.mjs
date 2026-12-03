// CI runner 跑在 UTC，本仓若干用例的固定时间戳写成 +08:00 表示。
//
// core 的 ISO_FORMATTER（packages/core/lib/util.mjs）是**模块级 Intl.DateTimeFormat**，
// 加载时就把宿主时区定型：在 import core 之后再改 process.env.TZ 是无效的（实测
// getTimezoneOffset 变成 -480，格式化结果仍是 +00:00）。
//
// 用法：作为测试文件的**第一条 import**（`import './helpers/pin-tz.mjs'`），
// 让 ESM 的导入求值顺序保证钉时区发生在 core 加载之前。判据本身不看 runner 的 TZ。
process.env.TZ = 'Asia/Shanghai'
