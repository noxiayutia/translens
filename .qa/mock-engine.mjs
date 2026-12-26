// 唯一实现：scripts/qa/mock-engine.mjs（T3a，A-B.1-6）。本文件只是 re-export shim，
// `node .qa/mock-engine.mjs [port]` 的行为与实现文件逐字相同（实现顶层即 listen）。
export * from '../scripts/qa/mock-engine.mjs';
