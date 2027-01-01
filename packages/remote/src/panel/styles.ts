export function buildPanelStyles(): string {
  return `    :root {
      color-scheme: light dark;
      --t-bg-editor: var(--vscode-editor-background, #1e1e1e);
      --t-bg-surface: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.08));
      --t-bg-elevated: var(--vscode-sideBar-background, var(--vscode-editor-background, #252526));
      --t-bg-input: var(--vscode-input-background, rgba(128, 128, 128, 0.14));
      --t-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.22));
      --t-border-strong: var(--vscode-input-border, rgba(128, 128, 128, 0.32));
      --t-fg: var(--vscode-foreground, #e2e4e8);
      --t-fg-muted: var(--vscode-descriptionForeground, #9da1a8);
      --t-accent: var(--vscode-textLink-foreground, #3794ff);
      --t-btn-primary: var(--vscode-button-background, #0e639c);
      --t-btn-primary-fg: var(--vscode-button-foreground, #ffffff);
      --t-btn-primary-hover: var(--vscode-button-hoverBackground, #1177bb);
      --t-btn-sec: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.2));
      --t-btn-sec-fg: var(--vscode-button-secondaryForeground, var(--vscode-foreground, #e2e4e8));
      --t-btn-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.3));
      --t-pass-bg: rgba(46, 160, 67, 0.16);
      --t-pass-fg: var(--vscode-testing-iconPassed, #3fb950);
      --t-warn-bg: rgba(210, 153, 34, 0.18);
      --t-warn-fg: var(--vscode-editorWarning-foreground, #e3b341);
      --t-fail-bg: rgba(248, 81, 73, 0.16);
      --t-fail-fg: var(--vscode-testing-iconFailed, #f85149);
      --t-neutral-bg: rgba(128, 128, 128, 0.16);
      --t-toggle-off: rgba(128, 128, 128, 0.42);
      --t-toggle-on: #2ea043;
      --t-seg-bg: rgba(128, 128, 128, 0.14);
      --t-seg-active: var(--vscode-editor-background, #36363c);
      --t-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 0;
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--t-fg);
      background: var(--t-bg-editor);
      line-height: 1.5;
    }

    .panel-root {
      max-width: 920px;
      margin: 0 auto;
      padding: 22px 24px 36px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .hidden {
      display: none !important;
    }

    /* Top-Center Toast */
    .toast {
      position: fixed;
      top: 14px;
      left: 50%;
      z-index: 80;
      padding: 8px 16px;
      border-radius: 6px;
      background: var(--t-bg-elevated);
      border: 1px solid var(--t-accent);
      color: var(--t-fg);
      font-size: 12px;
      font-weight: 500;
      box-shadow: var(--t-shadow);
      opacity: 0;
      transform: translate(-50%, -6px);
      pointer-events: none;
      transition: opacity 0.18s ease, transform 0.18s ease;
      max-width: calc(100vw - 32px);
      text-align: center;
    }
    .toast.show {
      opacity: 1;
      transform: translate(-50%, 0);
    }

    /* Header */
    .panel-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 14px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--t-border);
    }
    .header-left {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .title-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
    }
    .title-row h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    .meta-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 12px;
      color: var(--t-fg-muted);
    }
    .meta-sep {
      opacity: 0.45;
    }

    /* Pills */
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.45;
      white-space: nowrap;
    }
    .pill-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }
    .pill-pass { background: var(--t-pass-bg); color: var(--t-pass-fg); }
    .pill-warn { background: var(--t-warn-bg); color: var(--t-warn-fg); }
    .pill-fail { background: var(--t-fail-bg); color: var(--t-fail-fg); }
    .pill-neutral { background: var(--t-neutral-bg); color: var(--t-fg-muted); }

    .multi-win-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 8px;
      border-radius: 4px;
      background: var(--t-neutral-bg);
      border: 1px solid var(--t-border);
      color: var(--t-fg-muted);
      font-size: 11.5px;
      cursor: help;
    }

    /* Buttons */
    .header-actions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    button {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      cursor: pointer;
      border: 1px solid transparent;
      border-radius: 5px;
      padding: 5px 11px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      transition: background 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--t-btn-primary);
      color: var(--t-btn-primary-fg);
    }
    .btn-primary:hover {
      background: var(--t-btn-primary-hover);
    }
    .btn-secondary {
      background: var(--t-btn-sec);
      color: var(--t-btn-sec-fg);
      border-color: var(--t-border);
    }
    .btn-secondary:hover {
      background: var(--t-btn-sec-hover);
    }
    .btn-danger-ghost {
      background: transparent;
      color: var(--t-fail-fg);
      border-color: rgba(248, 81, 73, 0.35);
    }
    .btn-danger-ghost:hover {
      background: var(--t-fail-bg);
    }
    .btn-sm {
      padding: 3px 8px;
      font-size: 11.5px;
    }
    .link-btn {
      background: none;
      border: none;
      color: var(--t-accent);
      padding: 0;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .link-btn:hover {
      text-decoration: underline;
    }

    /* Conflict Warning Banner */
    .conflict-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      padding: 11px 14px;
      border-radius: 7px;
      background: var(--t-warn-bg);
      border: 1px solid rgba(210, 153, 34, 0.45);
      color: var(--t-fg);
      font-size: 12.5px;
    }
    .conflict-banner-text {
      flex: 1 1 320px;
      line-height: 1.45;
    }

    /* Overview 3-column strip */
    .overview-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
    }
    @media (max-width: 720px) {
      .overview-grid {
        grid-template-columns: 1fr;
      }
    }
    .stat-tile {
      background: var(--t-bg-surface);
      border: 1px solid var(--t-border);
      border-radius: 7px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .stat-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .stat-label {
      font-size: 11.5px;
      color: var(--t-fg-muted);
      font-weight: 500;
    }
    .stat-main {
      font-size: 14px;
      font-weight: 650;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      word-break: break-all;
    }
    .stat-sub {
      font-size: 11.5px;
      color: var(--t-fg-muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .mono {
      font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
    }

    /* Cards */
    .card {
      background: var(--t-bg-surface);
      border: 1px solid var(--t-border);
      border-radius: 8px;
      padding: 16px 18px;
    }
    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 14px;
    }
    .card-title {
      margin: 0;
      font-size: 12px;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--t-fg-muted);
    }
    .card-sub-hint {
      font-size: 11.5px;
      color: var(--t-fg-muted);
    }

    /* Toggle switch */
    .switch {
      position: relative;
      display: inline-flex;
      align-items: center;
      flex-shrink: 0;
      cursor: pointer;
    }
    .switch input {
      position: absolute;
      opacity: 0;
      width: 0;
      height: 0;
    }
    .switch-track {
      width: 38px;
      height: 20px;
      border-radius: 999px;
      background: var(--t-toggle-off);
      transition: background 0.16s ease;
      position: relative;
    }
    .switch-thumb {
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: #ffffff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
      transition: transform 0.16s ease;
    }
    .switch input:checked + .switch-track {
      background: var(--t-toggle-on);
    }
    .switch input:checked + .switch-track .switch-thumb {
      transform: translateX(18px);
    }
    .switch input:focus-visible + .switch-track {
      outline: 2px solid var(--t-accent);
      outline-offset: 2px;
    }

    /* Segmented control */
    .segmented {
      display: inline-flex;
      align-items: center;
      padding: 2px;
      border-radius: 6px;
      background: var(--t-seg-bg);
      border: 1px solid var(--t-border);
      gap: 2px;
    }
    .seg-btn {
      padding: 4px 11px;
      border-radius: 4px;
      border: none;
      background: transparent;
      color: var(--t-fg-muted);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .seg-btn:hover {
      color: var(--t-fg);
    }
    .seg-btn.active {
      background: var(--t-seg-active);
      color: var(--t-fg);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
    }

    /* Unified Flat Settings Rows */
    .settings-rows {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .setting-row {
      display: grid;
      grid-template-columns: 176px 1fr;
      align-items: center;
      gap: 12px;
    }
    @media (max-width: 680px) {
      .setting-row {
        grid-template-columns: 1fr;
        gap: 6px;
      }
    }
    .setting-row-label {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--t-fg);
    }
    .setting-row-sub {
      font-size: 11px;
      color: var(--t-fg-muted);
      display: block;
      font-weight: 400;
    }
    .inline-group {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .inline-group-between {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      width: 100%;
    }
    .inline-hint {
      font-size: 11.5px;
      color: var(--t-fg-muted);
    }
    .field-unit {
      font-size: 12px;
      color: var(--t-fg-muted);
    }
    .ml-gap {
      margin-left: 6px;
    }

    input[type="text"],
    input[type="number"],
    select {
      background: var(--t-bg-input);
      color: var(--t-fg);
      border: 1px solid var(--t-border-strong);
      border-radius: 5px;
      padding: 5px 9px;
      font-family: inherit;
      font-size: 12.5px;
      height: 30px;
    }
    input[type="text"]:focus,
    input[type="number"]:focus,
    select:focus {
      outline: none;
      border-color: var(--t-accent);
    }
    .w-proto { min-width: 112px; }
    .w-host { width: 155px; }
    .w-port { width: 88px; }
    .w-log { width: 240px; }

    /* Collapsible More Settings */
    details.advanced-block {
      margin-top: 16px;
      border-top: 1px solid var(--t-border);
      padding-top: 12px;
    }
    details.advanced-block summary {
      cursor: pointer;
      list-style: none;
      display: flex;
      align-items: center;
      font-size: 12.5px;
      font-weight: 550;
      color: var(--t-fg-muted);
      user-select: none;
    }
    details.advanced-block summary:hover {
      color: var(--t-fg);
    }
    details.advanced-block summary::-webkit-details-marker {
      display: none;
    }
    details.advanced-block summary .chev {
      display: inline-block;
      transition: transform 0.15s ease;
      margin-right: 6px;
    }
    details.advanced-block[open] summary .chev {
      transform: rotate(90deg);
    }
    .advanced-body {
      margin-top: 12px;
      padding: 12px 14px;
      border-radius: 7px;
      background: var(--t-bg-elevated);
      border: 1px solid var(--t-border);
      display: flex;
      flex-direction: column;
      gap: 11px;
    }
    .advanced-divider {
      height: 1px;
      background: var(--t-border);
      margin: 2px 0;
    }

    /* Tables */
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--t-border);
      vertical-align: middle;
    }
    th {
      font-size: 11.5px;
      color: var(--t-fg-muted);
      font-weight: 600;
    }
    tr:last-child td {
      border-bottom: none;
    }
    .num {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .bucket-cell {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 500;
    }
    .bucket-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .dot-ide { background: #3794ff; }
    .dot-direct { background: #3fb950; }
    .dot-agent-proxy { background: #d29922; }
    .diag-col-check { width: 210px; }
    .diag-col-status { width: 82px; }
    .diag-detail {
      font-size: 12px;
      color: var(--t-fg-muted);
      word-break: break-word;
    }
    .diag-empty {
      font-size: 12px;
      color: var(--t-fg-muted);
      padding: 4px 0;
    }`;
}
