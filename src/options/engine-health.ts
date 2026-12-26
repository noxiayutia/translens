// src/options/engine-health.ts
//
// 健康状态存储的实现已下沉到 `src/shared/engine-health.ts`（SW 与设置页共用同一份）。
// 这里保留完整 re-export，既有导入路径与源码守卫（`tests/options/no-innerhtml.test.ts`）不受影响。
export * from '../shared/engine-health';
