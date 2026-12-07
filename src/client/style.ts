import { T } from '@dsh-plugin/dsh-loader/client';

/**
 * dsh-nexus 客户端统一样式表：
 * - 全部颜色消费 DSH Shell 语义 CSS 变量，无缝跟随深色/浅色主题；
 * - 弹出层强制满足 AGENTS.md 布局规范：上下 margin >= 120px，max-height: calc(100dvh - 240px)，
 *   头部与操作栏固定可见，中间正文由 dsh-loader Scrollbar 承担内部滚动。
 */
export const NEXUS_CSS = `
.dshn-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: ${T.bgBase};
  color: ${T.labelPrimary};
  font-size: 13px;
}

.dshn-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid ${T.borderSubtle};
  flex-shrink: 0;
}

.dshn-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  min-width: 0;
}

.dshn-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.dshn-tabs {
  display: flex;
  gap: 4px;
  padding: 6px 12px;
  border-bottom: 1px solid ${T.borderSubtle};
  background: ${T.bgSubtle};
  flex-shrink: 0;
}

.dshn-tab {
  border: none;
  background: transparent;
  color: ${T.labelSecondary};
  padding: 5px 10px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
}

.dshn-tab.active {
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.dshn-scroll {
  flex: 1;
  min-height: 0;
}

.dshn-body {
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dshn-card {
  background: ${T.bgLayer1};
  border: 1px solid ${T.borderSubtle};
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dshn-peer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid ${T.borderSubtle};
  background: ${T.bgBase};
  cursor: pointer;
}

.dshn-peer-row:hover {
  background: ${T.bgHover};
}

.dshn-peer-row.nested {
  margin-left: 16px;
  border-left: 2px solid ${T.accent};
}

.dshn-peer-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.dshn-peer-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: ${T.labelPrimary};
}

.dshn-sub {
  font-size: 11px;
  color: ${T.labelTertiary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dshn-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: ${T.bgSubtle};
  color: ${T.labelSecondary};
  border: 1px solid ${T.borderSubtle};
}

.dshn-badge.accent {
  color: ${T.accent};
  border-color: ${T.accent};
}

.dshn-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: ${T.labelCaption};
}

.dshn-dot.running { background: #3b82f6; }
.dshn-dot.idle { background: #10b981; }
.dshn-dot.waiting_approval { background: #f59e0b; }
.dshn-dot.error { background: #ef4444; }
.dshn-dot.initializing { background: #8b5cf6; }
.dshn-dot.closed { background: ${T.labelCaption}; }

.dshn-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid ${T.border};
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-size: 12px;
  cursor: pointer;
}

.dshn-btn:hover:not(:disabled) {
  background: ${T.bgHover};
}

.dshn-btn.primary {
  background: ${T.buttonPrimaryFill};
  color: ${T.buttonPrimaryForeground};
  border-color: transparent;
}

.dshn-btn.danger {
  color: ${T.danger};
  border-color: ${T.danger};
}

.dshn-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.dshn-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid #f59e0b;
  background: rgba(245, 158, 11, 0.12);
  color: ${T.labelPrimary};
  font-size: 12px;
  margin-bottom: 6px;
}

.dshn-header-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid ${T.border};
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-size: 12px;
  cursor: pointer;
}

.dshn-header-pill:hover {
  background: ${T.bgHover};
}

.dshn-tool-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid ${T.borderSubtle};
  background: ${T.bgLayer1};
  font-size: 12px;
}

.dshn-tool-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
}

.dshn-code {
  margin: 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: ${T.bgSubtle};
  font-family: ${T.fontCode};
  font-size: 11px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 弹出层强制上下保留 >= 120px margin 与 calc(100dvh - 240px) 最大高度 */
.dshn-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 0 16px;
}

.dshn-modal-dialog {
  width: 100%;
  max-width: 540px;
  margin-top: 120px;
  margin-bottom: 120px;
  max-height: calc(100dvh - 240px);
  display: flex;
  flex-direction: column;
  background: ${T.bgBase};
  color: ${T.labelPrimary};
  border: 1px solid ${T.border};
  border-radius: 12px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.dshn-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid ${T.borderSubtle};
  font-weight: 600;
  flex-shrink: 0;
}

.dshn-modal-scroll {
  flex: 1;
  min-height: 0;
}

.dshn-modal-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dshn-modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 16px;
  border-top: 1px solid ${T.borderSubtle};
  flex-shrink: 0;
}

.dshn-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dshn-field label {
  font-size: 12px;
  font-weight: 500;
  color: ${T.labelSecondary};
}

.dshn-input,
.dshn-select,
.dshn-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid ${T.border};
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-size: 13px;
}

.dshn-textarea {
  min-height: 76px;
  resize: vertical;
}

.dshn-error {
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid ${T.danger};
  color: ${T.danger};
  background: rgba(239, 68, 68, 0.08);
  font-size: 12px;
}
`;
