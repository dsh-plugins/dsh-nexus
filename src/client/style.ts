import { T } from '@dsh-plugin/dsh-loader/client';

/**
 * dsh-nexus 客户端统一样式表：
 * - 全部颜色消费 DSH Shell 语义 CSS 变量，自动适配深色与浅色主题；
 * - 严格保持 3 档字号（14px / 13px / 12px）与对齐基准；
 * - 弹出层强制满足 AGENTS.md 布局规范：上下 margin >= 120px，max-height: calc(100dvh - 240px)，
 *   头部与操作栏固定可见，中间正文由 dsh-loader Scrollbar 承担内部滚动；
 * - 弹层遮罩层级与 DSH 原生 Modal 对齐（z-index: 1000），确保 portal 化的 DshMenu（z-index: 1100）始终浮于弹层之上。
 */
export const NEXUS_CSS = `
.dshn-panel,
.dshn-modal-backdrop,
.dshn-banner,
.dshn-tool-card,
.dshn-header-trigger,
.dshn-footer-btn {
  --dshn-text-heading: 14px;
  --dshn-text-body: 13px;
  --dshn-text-sm: 12px;
  --dshn-ease: cubic-bezier(0.22, 1, 0.36, 1);
}

.dshn-panel {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: ${T.bgBase};
  color: ${T.labelPrimary};
  font-size: var(--dshn-text-body);
  line-height: 1.5;
}

.dshn-num {
  font-variant-numeric: tabular-nums;
}

.dshn-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid ${T.borderSubtle};
  flex-shrink: 0;
  min-width: 0;
}

.dshn-title-group {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.dshn-masthead-title {
  font-size: var(--dshn-text-heading);
  font-weight: 600;
  letter-spacing: -0.015em;
  color: ${T.labelPrimary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dshn-switcher-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  padding: 4px 8px;
  margin-left: -4px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: ${T.labelPrimary};
  font-family: inherit;
  font-size: var(--dshn-text-heading);
  font-weight: 600;
  letter-spacing: -0.015em;
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease), border-color 160ms var(--dshn-ease);
}

.dshn-switcher-trigger:hover {
  background: ${T.bgHover};
}

.dshn-switcher-trigger[aria-expanded="true"] {
  background: ${T.bgLayer1};
  border-color: ${T.borderSubtle};
}

.dshn-switcher-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dshn-switcher-count {
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  color: ${T.labelTertiary};
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.dshn-switcher-caret {
  display: inline-flex;
  flex-shrink: 0;
  color: ${T.labelTertiary};
  transition: transform 160ms var(--dshn-ease);
}

.dshn-switcher-trigger[aria-expanded="true"] .dshn-switcher-caret {
  transform: rotate(180deg);
}

.dshn-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.dshn-tabs {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 14px;
  border-bottom: 1px solid ${T.borderSubtle};
  background: transparent;
  flex-shrink: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.dshn-tabs::-webkit-scrollbar {
  display: none;
}

.dshn-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: ${T.labelSecondary};
  padding: 9px 2px;
  cursor: pointer;
  font-family: inherit;
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  white-space: nowrap;
  transition: color 160ms var(--dshn-ease);
}

.dshn-tab:hover {
  color: ${T.labelPrimary};
}

.dshn-tab.active {
  color: ${T.labelPrimary};
  font-weight: 600;
}

.dshn-tab.active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: ${T.labelPrimary};
}

.dshn-tab-count {
  color: ${T.labelTertiary};
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}

.dshn-tab.active .dshn-tab-count {
  color: ${T.labelSecondary};
}

.dshn-scroll {
  flex: 1;
  min-height: 0;
}

.dshn-body {
  padding: 12px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.dshn-cwd-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: ${T.bgSubtle};
  color: ${T.labelSecondary};
  font-size: var(--dshn-text-sm);
  min-width: 0;
}

.dshn-cwd-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.dshn-cwd-path {
  font-family: ${T.fontCode};
  font-size: var(--dshn-text-sm);
  color: ${T.labelSecondary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dshn-list {
  display: flex;
  flex-direction: column;
}

.dshn-peer-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 8px;
  margin: 0 -8px;
  border-radius: 8px;
  border-bottom: 1px solid ${T.borderSubtle};
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease);
}

.dshn-peer-row:last-child {
  border-bottom-color: transparent;
}

.dshn-peer-row:hover {
  background: ${T.bgHover};
}

.dshn-peer-row.nested {
  margin-left: 10px;
  padding-left: 14px;
  border-left: 2px solid ${T.border};
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.dshn-list-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 2px;
  border-bottom: 1px solid ${T.borderSubtle};
}

.dshn-list-row:last-child {
  border-bottom-color: transparent;
}

.dshn-peer-leading {
  padding-top: 6px;
  flex-shrink: 0;
}

.dshn-peer-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.dshn-peer-line1 {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.dshn-peer-alias {
  font-size: var(--dshn-text-body);
  font-weight: 600;
  color: ${T.labelPrimary};
}

.dshn-peer-harness {
  font-size: var(--dshn-text-sm);
  color: ${T.labelSecondary};
}

.dshn-meta-sep {
  color: ${T.labelCaption};
  font-size: var(--dshn-text-sm);
  user-select: none;
}

.dshn-inline-accent {
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  color: ${T.accent};
}

.dshn-inline-status {
  font-size: var(--dshn-text-sm);
  font-weight: 500;
}

.dshn-inline-status.waiting_approval { color: #d97706; }
.dshn-inline-status.error { color: ${T.danger}; }
.dshn-inline-status.closed { color: ${T.labelTertiary}; }
.dshn-inline-status.open { color: ${T.labelSecondary}; }
.dshn-inline-status.in_progress { color: #3b82f6; }
.dshn-inline-status.done { color: #10b981; }
.dshn-inline-status.blocked { color: #f59e0b; }

.dshn-inline-lock {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: var(--dshn-text-sm);
  color: ${T.labelSecondary};
  font-variant-numeric: tabular-nums;
}

.dshn-sub {
  font-size: var(--dshn-text-sm);
  color: ${T.labelTertiary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dshn-sub-wrap {
  font-size: var(--dshn-text-sm);
  color: ${T.labelSecondary};
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.dshn-sub-error {
  font-size: var(--dshn-text-sm);
  color: ${T.danger};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dshn-prose {
  font-size: var(--dshn-text-body);
  color: ${T.labelPrimary};
  line-height: 1.55;
  max-width: 65ch;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.dshn-row-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  opacity: 0.25;
  transition: opacity 160ms var(--dshn-ease);
}

.dshn-peer-row:hover .dshn-row-actions,
.dshn-peer-row:focus-within .dshn-row-actions {
  opacity: 1;
}

@media (hover: none) {
  .dshn-row-actions {
    opacity: 1;
  }
}

.dshn-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: ${T.labelSecondary};
  cursor: pointer;
  flex-shrink: 0;
  transition: background-color 160ms var(--dshn-ease), color 160ms var(--dshn-ease);
}

.dshn-icon-btn:hover:not(:disabled) {
  background: ${T.bgHover};
  color: ${T.labelPrimary};
}

.dshn-icon-btn.danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.12);
  color: ${T.danger};
}

.dshn-icon-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dshn-dot {
  position: relative;
  display: inline-block;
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
.dshn-dot.open { background: ${T.labelTertiary}; }
.dshn-dot.in_progress { background: #3b82f6; }
.dshn-dot.done { background: #10b981; }
.dshn-dot.blocked { background: #f59e0b; }

.dshn-dot.running::after,
.dshn-dot.waiting_approval::after {
  content: '';
  position: absolute;
  inset: -3px;
  border-radius: 50%;
  border: 1.5px solid currentColor;
  opacity: 0.35;
  animation: dshn-pulse 2.2s var(--dshn-ease) infinite;
}

.dshn-dot.running::after {
  color: #3b82f6;
}

.dshn-dot.waiting_approval::after {
  color: #f59e0b;
}

.dshn-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid ${T.border};
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-family: inherit;
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease), border-color 160ms var(--dshn-ease), color 160ms var(--dshn-ease);
}

.dshn-btn:hover:not(:disabled) {
  background: ${T.bgHover};
}

.dshn-btn.ghost {
  border-color: transparent;
  background: transparent;
  color: ${T.labelSecondary};
}

.dshn-btn.ghost:hover:not(:disabled) {
  background: ${T.bgHover};
  color: ${T.labelPrimary};
}

.dshn-btn.primary {
  background: ${T.buttonPrimaryFill};
  color: ${T.buttonPrimaryForeground};
  border-color: transparent;
  font-weight: 500;
}

.dshn-btn.primary:hover:not(:disabled) {
  opacity: 0.92;
  background: ${T.buttonPrimaryFill};
}

.dshn-btn.danger-ghost {
  border-color: transparent;
  background: transparent;
  color: ${T.labelSecondary};
}

.dshn-btn.danger-ghost:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.12);
  color: ${T.danger};
}

.dshn-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.dshn-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 12px;
  padding: 36px 20px;
}

.dshn-empty h3 {
  margin: 0;
  font-size: var(--dshn-text-heading);
  font-weight: 600;
  letter-spacing: -0.015em;
  color: ${T.labelPrimary};
}

.dshn-empty p {
  margin: 0;
  max-width: 50ch;
  text-wrap: balance;
  font-size: var(--dshn-text-body);
  color: ${T.labelSecondary};
}

.dshn-readiness-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 10px 14px;
  padding: 4px 0 6px;
}

.dshn-readiness-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--dshn-text-sm);
  color: ${T.labelSecondary};
}

.dshn-readiness-item.unavailable {
  color: ${T.labelCaption};
}

.dshn-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dshn-section-title {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--dshn-text-heading);
  font-weight: 600;
  letter-spacing: -0.015em;
  color: ${T.labelPrimary};
}

.dshn-section-count {
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  color: ${T.labelTertiary};
  font-variant-numeric: tabular-nums;
}

.dshn-topology-wrap {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dshn-topology-stage {
  border: 1px solid ${T.borderSubtle};
  border-radius: 10px;
  background: ${T.bgLayer1};
  padding: 8px;
  overflow: hidden;
}

.dshn-topology-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  font-size: var(--dshn-text-sm);
  color: ${T.labelSecondary};
}

.dshn-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.dshn-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid ${T.borderSubtle};
  border-left: 3px solid #f59e0b;
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-size: var(--dshn-text-sm);
  margin-bottom: 6px;
}

.dshn-banner-info {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.dshn-header-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid ${T.borderSubtle};
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-family: inherit;
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease), border-color 160ms var(--dshn-ease);
}

.dshn-header-trigger:hover {
  background: ${T.bgHover};
  border-color: ${T.border};
}

.dshn-footer-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 10px;
  border-radius: 8px;
  border: none;
  background: transparent;
  color: ${T.labelPrimary};
  font-family: inherit;
  font-size: var(--dshn-text-body);
  font-weight: 500;
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease);
}

.dshn-footer-btn:hover {
  background: ${T.bgHover};
}

.dshn-tool-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid ${T.borderSubtle};
  background: ${T.bgLayer1};
  font-size: var(--dshn-text-sm);
}

.dshn-tool-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dshn-tool-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  color: ${T.labelPrimary};
}

.dshn-tool-title {
  font-size: var(--dshn-text-body);
  font-weight: 600;
  color: ${T.labelPrimary};
}

.dshn-tool-action-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: ${T.accent};
  font-family: inherit;
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease);
}

.dshn-tool-action-link:hover {
  background: ${T.bgHover};
}

.dshn-code {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: ${T.bgSubtle};
  color: ${T.labelSecondary};
  font-family: ${T.fontCode};
  font-size: var(--dshn-text-sm);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}

/* 弹出层强制上下保留 >= 120px margin 与 calc(100dvh - 240px) 最大高度 */
.dshn-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1000;
  background: rgba(0, 0, 0, 0.48);
  backdrop-filter: blur(3px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 0 16px;
  animation: dshn-fade-in 160ms var(--dshn-ease);
}

.dshn-modal-dialog {
  width: 100%;
  max-width: 560px;
  margin-top: 120px;
  margin-bottom: 120px;
  max-height: calc(100dvh - 240px);
  display: flex;
  flex-direction: column;
  background: ${T.bgBase};
  color: ${T.labelPrimary};
  border: 1px solid ${T.border};
  border-radius: 14px;
  box-shadow: 0 20px 56px rgba(0, 0, 0, 0.34);
  overflow: hidden;
  animation: dshn-dialog-in 180ms var(--dshn-ease);
}

.dshn-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 16px;
  border-bottom: 1px solid ${T.borderSubtle};
  font-size: var(--dshn-text-heading);
  font-weight: 600;
  letter-spacing: -0.015em;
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
  gap: 14px;
}

.dshn-modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid ${T.borderSubtle};
  flex-shrink: 0;
}

.dshn-divider {
  height: 1px;
  background: ${T.borderSubtle};
  margin: 2px 0;
}

.dshn-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.dshn-field-pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr);
  gap: 10px;
}

.dshn-field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.dshn-field label {
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  color: ${T.labelSecondary};
}

.dshn-link-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 5px;
  border: none;
  background: transparent;
  color: ${T.labelSecondary};
  font-family: inherit;
  font-size: var(--dshn-text-sm);
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease), color 160ms var(--dshn-ease);
}

.dshn-link-btn:hover:not(:disabled) {
  background: ${T.bgHover};
  color: ${T.labelPrimary};
}

.dshn-link-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.dshn-input,
.dshn-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid ${T.border};
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-family: inherit;
  font-size: var(--dshn-text-body);
  line-height: 1.45;
  transition: border-color 160ms var(--dshn-ease), background-color 160ms var(--dshn-ease);
}

.dshn-input:focus,
.dshn-textarea:focus {
  outline: none;
  border-color: ${T.accent};
  background: ${T.bgBase};
}

.dshn-textarea {
  min-height: 76px;
  resize: vertical;
}

.dshn-menu-full {
  display: flex;
  width: 100%;
}

.dshn-menu-full > * {
  width: 100%;
}

.dshn-picker-trigger {
  width: 100%;
  min-height: 34px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid ${T.border};
  background: ${T.bgLayer1};
  color: ${T.labelPrimary};
  font-family: inherit;
  font-size: var(--dshn-text-body);
  text-align: left;
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease), border-color 160ms var(--dshn-ease);
}

.dshn-picker-trigger:hover:not(:disabled) {
  background: ${T.bgHover};
}

.dshn-picker-trigger[aria-expanded="true"] {
  border-color: ${T.accent};
  background: ${T.bgBase};
}

.dshn-picker-trigger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.dshn-picker-text {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.dshn-picker-primary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: ${T.labelPrimary};
}

.dshn-picker-secondary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: ${T.labelTertiary};
  font-size: var(--dshn-text-sm);
}

.dshn-picker-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  color: ${T.labelTertiary};
  font-size: var(--dshn-text-sm);
}

.dshn-picker-caret {
  display: inline-flex;
  transition: transform 160ms var(--dshn-ease);
}

.dshn-picker-trigger[aria-expanded="true"] .dshn-picker-caret {
  transform: rotate(180deg);
}

.dshn-harness-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 1px;
  border: 1px solid ${T.border};
  border-radius: 8px;
  background: ${T.borderSubtle};
  overflow: hidden;
}

.dshn-harness-opt {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 2px;
  padding: 8px 10px;
  border: none;
  background: ${T.bgLayer1};
  color: ${T.labelSecondary};
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: background-color 160ms var(--dshn-ease), color 160ms var(--dshn-ease);
}

.dshn-harness-opt:hover:not(:disabled) {
  background: ${T.bgHover};
  color: ${T.labelPrimary};
}

.dshn-harness-opt.active {
  background: ${T.bgBase};
  color: ${T.labelPrimary};
  box-shadow: inset 0 0 0 1.5px ${T.accent};
}

.dshn-harness-opt:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.dshn-harness-name {
  font-size: var(--dshn-text-body);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.dshn-harness-opt.active .dshn-harness-name {
  font-weight: 600;
}

.dshn-harness-meta {
  font-size: var(--dshn-text-sm);
  color: ${T.labelTertiary};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.dshn-segmented {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid ${T.borderSubtle};
  background: ${T.bgSubtle};
}

.dshn-seg-btn {
  flex: 1 1 0;
  min-width: 48px;
  height: 30px;
  padding: 0 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: ${T.labelSecondary};
  font-family: inherit;
  font-size: var(--dshn-text-sm);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 160ms var(--dshn-ease), color 160ms var(--dshn-ease), box-shadow 160ms var(--dshn-ease);
}

.dshn-seg-btn:hover:not(:disabled) {
  color: ${T.labelPrimary};
}

.dshn-seg-btn.active {
  background: ${T.bgBase};
  color: ${T.labelPrimary};
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}

.dshn-readonly-box {
  min-height: 34px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid ${T.borderSubtle};
  background: ${T.bgSubtle};
  color: ${T.labelTertiary};
  font-size: var(--dshn-text-sm);
}

.dshn-error {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid ${T.danger};
  color: ${T.danger};
  background: rgba(239, 68, 68, 0.08);
  font-size: var(--dshn-text-sm);
}

@container (max-width: 420px) {
  .dshn-toolbar {
    padding: 8px 10px;
  }

  .dshn-tabs {
    padding: 0 10px;
    gap: 12px;
  }

  .dshn-body {
    padding: 10px 10px 16px;
    gap: 16px;
  }

  .dshn-btn-label-optional {
    display: none;
  }
}

@media (max-width: 520px) {
  .dshn-harness-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .dshn-field-pair {
    grid-template-columns: 1fr;
  }
}

@keyframes dshn-fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes dshn-dialog-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.99);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@keyframes dshn-pulse {
  0%, 100% {
    opacity: 0.4;
    transform: scale(1);
  }
  50% {
    opacity: 0;
    transform: scale(1.65);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dshn-modal-backdrop,
  .dshn-modal-dialog,
  .dshn-dot.running::after,
  .dshn-dot.waiting_approval::after {
    animation: none;
  }

  .dshn-switcher-trigger,
  .dshn-switcher-caret,
  .dshn-tab,
  .dshn-peer-row,
  .dshn-row-actions,
  .dshn-icon-btn,
  .dshn-btn,
  .dshn-header-trigger,
  .dshn-footer-btn,
  .dshn-tool-action-link,
  .dshn-link-btn,
  .dshn-input,
  .dshn-textarea,
  .dshn-picker-trigger,
  .dshn-picker-caret,
  .dshn-harness-opt,
  .dshn-seg-btn {
    transition: none;
  }
}
`;
