import { renderComponentIsHtmlToBuffer as render, type RenderOptions } from 'jsxp';
import type { ComponentType } from 'react';

// 保留旧版调用方的失败返回值，渲染引擎与截图格式沿用 jsxp 默认值。
export async function renderComponentIsHtmlToBuffer<P extends Record<string, unknown>>(
  component: ComponentType<P>,
  props: P,
  options?: RenderOptions
): Promise<Buffer | false> {
  return (await render(component, props, options)) ?? false;
}
