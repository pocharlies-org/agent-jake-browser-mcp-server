/**
 * Tab management tools: newTab, listTabs, switchTab, claimTab, closeTab.
 */
import { z } from 'zod';
import { createTool, textResult, errorResult } from './types.js';
import type { Tool } from '../types.js';
import { MAX_KEEP_MINUTES } from '../tab-reaper.js';
import { CLAIM_TAB_ARGS } from '@agent-jake-browser/protocol';

const newTabResultSchema = z.object({
  tab: z.object({ id: z.number().int().nonnegative(), windowId: z.number().int().optional() }),
  windowId: z.number().int().optional(),
});

/** Handled by the server (src/tab-reaper.ts); never sent to the extension. */
const KEEP_OPEN_MINUTES = z.number()
  .int()
  .min(1)
  .max(MAX_KEEP_MINUTES)
  .optional()
  .describe(
    `Keep this tab open for this many minutes even if your session ends or leaves it idle (max ${MAX_KEEP_MINUTES}). ` +
    'Only for a tab that must outlive the session, such as a payment waiting for a person.',
  );

/**
 * Open a new tab.
 */
export const newTabTool: Tool = createTool({
  name: 'browser_new_tab',
  description:
    'Open a URL in a new browser tab and connect to it. The tab opens in the ' +
    'BACKGROUND so it does not steal the user\'s view; use switchTo: true only ' +
    'when the user is meant to see it.',
  schema: z.object({
    url: z.string().url().describe('URL to open in the new tab'),
    switchTo: z.boolean()
      .optional()
      .default(false)
      .describe('Bring the new tab to the front after opening it (default: false, stays in background)'),
    keepOpenMinutes: KEEP_OPEN_MINUTES,
    windowId: z.number().int().positive().optional().describe(
      'Id of an already-open browser window to put the tab in (see browser_list_tabs). ' +
      'Omit to open in the window your session already uses.',
    ),
    profile: z.string().optional().describe(
      'Chrome profile to open in (see browser_list_connections). Fails with "not available" ' +
      'when that profile is not connected; it never opens in another one.',
    ),
  }),
  async handle(context, params) {
    const response = await context.send('browser_new_tab', {
      url: params.url,
      switchTo: params.switchTo,
      ...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
    });

    if (!response.success) {
      return errorResult(response.error?.message ?? 'New tab failed');
    }

    const result = newTabResultSchema.safeParse(response.result);
    if (!result.success) {
      return errorResult('New tab response is missing a valid tab.id');
    }
    // Where it landed, so the caller never has to ask (INFRA-1726 C5): the one the call is bound to
    // ("active" moves whenever another browser reconnects mid-call, JAKE-9); the window is what the browser reported (fallback: the one requested).
    const profile = context.listConnections?.().find((c) => (context.connectionId ? c.connectionId === context.connectionId : c.active))?.profile;
    const windowId = result.data.windowId ?? result.data.tab.windowId ?? params.windowId;
    const where = [
      profile ? `profile "${profile}"` : '',
      typeof windowId === 'number' ? `window ${windowId}` : '',
    ].filter(Boolean).join(', ');
    return textResult(
      `Opened new tab (id: ${result.data.tab.id}) with ${params.url}${where ? ` in ${where}` : ''}`,
    );
  },
});

/**
 * List all open tabs.
 */
export const listTabsTool: Tool = createTool({
  name: 'browser_list_tabs',
  description: 'List all open browser tabs with their IDs, titles, and URLs.',
  schema: z.object({}),
  async handle(context) {
    const response = await context.send('browser_list_tabs');

    if (!response.success) {
      return errorResult(response.error?.message ?? 'List tabs failed');
    }

    const rawTabs = response.result as Array<{
      id: number;
      title: string;
      url: string;
      active: boolean;
      connected: boolean;
    }> | { tabs?: Array<{
      id: number;
      title: string;
      url: string;
      active: boolean;
      connected: boolean;
    }> };
    const tabs = Array.isArray(rawTabs) ? rawTabs : rawTabs.tabs ?? [];

    if (tabs.length === 0) {
      return textResult('No tabs found');
    }

    const formatted = tabs.map(tab => {
      const markers = [
        tab.active ? '(active)' : '',
        tab.connected ? '(connected)' : '',
      ].filter(Boolean).join(' ');
      return `[${tab.id}] ${tab.title} ${markers}\n    ${tab.url}`;
    }).join('\n\n');

    return textResult(formatted);
  },
});

/**
 * Switch to a different tab.
 */
export const switchTabTool: Tool = createTool({
  name: 'browser_switch_tab',
  description: 'Switch to a different browser tab by its ID.',
  schema: z.object({
    tabId: z.number().describe('ID of the tab to switch to'),
    keepOpenMinutes: KEEP_OPEN_MINUTES,
  }),
  async handle(context, params) {
    const response = await context.send('browser_switch_tab', {
      tabId: params.tabId,
    });

    if (!response.success) {
      return errorResult(response.error?.message ?? 'Switch tab failed');
    }

    return textResult(`Switched to tab ${params.tabId}`);
  },
});

/**
 * Send a tab to the background.
 */
export const sendToBackTool: Tool = createTool({
  name: 'browser_send_to_back',
  description:
    'Hide the connected (or given) tab by activating another tab of its window, ' +
    'giving the user their view back. Use browser_switch_tab to bring a tab to ' +
    'the front when the user is meant to see it.',
  schema: z.object({
    tabId: z.number()
      .optional()
      .describe('ID of the tab to hide. Omit to hide the connected tab.'),
  }),
  async handle(context, params) {
    const response = await context.send('browser_send_to_back', {
      tabId: params.tabId,
    });

    if (!response.success) {
      return errorResult(response.error?.message ?? 'Send to back failed');
    }

    return textResult(
      `Tab ${params.tabId ?? 'connected'} sent to background`
    );
  },
});

/**
 * Close a tab.
 */
export const closeTabTool: Tool = createTool({
  name: 'browser_close_tab',
  description: 'Close a browser tab by its ID. If no ID provided, closes the current tab.',
  schema: z.object({
    tabId: z.number().optional().describe('ID of the tab to close. Omit to close current tab.'),
  }),
  async handle(context, params) {
    const response = await context.send('browser_close_tab', {
      tabId: params.tabId,
    });

    if (!response.success) {
      return errorResult(response.error?.message ?? 'Close tab failed');
    }

    return textResult(params.tabId ? `Closed tab ${params.tabId}` : 'Closed current tab');
  },
});

/**
 * Take over a tab another session opened. Answered by the server (src/session-tabs.ts): the next
 * command already carries the tab as its target, so the extension has nothing to do.
 */
export const claimTabTool: Tool = createTool({
  name: 'browser_claim_tab',
  description:
    'Take over a tab that another session opened, after a command on it answered TAB_OWNED. ' +
    'The tab becomes yours and your session\'s current tab; the previous owner gets TAB_OWNED if it keeps using it. ' +
    'Tabs nobody opened (the user\'s own) cannot be claimed: adopt them with browser_switch_tab.',
  schema: CLAIM_TAB_ARGS,
  async handle(context, params) {
    if (!context.claimTab) return errorResult('browser_claim_tab needs an MCP session over the HTTP transport.');
    const claimed = await context.claimTab(params.tabId);
    return claimed.ok ? textResult(`Tab ${params.tabId} is now yours`) : errorResult(claimed.message);
  },
});

export const tabTools: Tool[] = [
  newTabTool,
  listTabsTool,
  switchTabTool,
  claimTabTool,
  sendToBackTool,
  closeTabTool,
];
