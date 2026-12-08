import * as React from 'react';
import * as ArcoNS from '@arco-design/web-react';
import arcoCss from 'virtual:arco-css';

const PLUGIN_ID = '@dsh-plugin/dsh-nexus';

export function injectStyle(pluginId: string, cssId: string, css: string): () => void {
  if (typeof document === 'undefined' || !css) {
    return () => {};
  }
  const tagId = `${pluginId}/${cssId}`;
  const selector = `style[data-plugin-css="${tagId}"]`;
  if (document.querySelector(selector) !== null) {
    return () => {};
  }
  const style = document.createElement('style');
  style.dataset.plugin = pluginId;
  style.dataset.pluginCss = tagId;
  style.textContent = css;
  document.head.appendChild(style);
  return () => {
    if (style.parentNode !== null) {
      style.parentNode.removeChild(style);
    }
  };
}

const SCROLLBAR_CSS = `
.dsh-nexus-scrollbar {
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35)) transparent;
}
`;

if (typeof document !== 'undefined') {
  if (document.querySelector('style[data-plugin-css="@dsh-plugin/dsh-loader/ui/arco.css"]') === null) {
    injectStyle(PLUGIN_ID, 'ui/arco.css', arcoCss);
  }
  injectStyle(PLUGIN_ID, 'ui/scrollbar.css', SCROLLBAR_CSS);
}

export const Arco: typeof ArcoNS = ArcoNS;

export interface ScrollbarProps extends React.HTMLAttributes<HTMLDivElement> {
  children?: React.ReactNode;
}

export const Scrollbar = React.forwardRef<HTMLDivElement, ScrollbarProps>(function Scrollbar(
  { children, className, style, ...rest },
  ref,
) {
  return React.createElement(
    'div',
    {
      ...rest,
      ref,
      className: className ? `dsh-nexus-scrollbar ${className}` : 'dsh-nexus-scrollbar',
      style: { overflowY: 'auto', ...style },
    },
    children,
  );
});
