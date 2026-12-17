import type { AiApproveScope, AiPendingApproval } from '@aiomne/protocol';
import { clientName, esc } from './ai-format.js';

const kinds = {
  command: '执行命令', 'exec-command': '执行命令', 'file-change': '修改文件',
  'apply-patch': '应用补丁', permissions: '申请权限', other: '请求审批',
};

/** Enforce the same request-specific choices in the click handler and the view. */
export function canDecide(request: AiPendingApproval, decision: 'allow' | 'deny', scope: AiApproveScope): boolean {
  if (request.canRespond === false) return false;
  if (decision === 'deny') return scope === 'once' && request.canDeny !== false;
  if (scope === 'session') return request.canAllowSession ?? request.canAllow !== false;
  return request.canAllow !== false;
}

export function approvalRow(request: AiPendingApproval, busyId: string, disabledReason: string): string {
  const busy = busyId === request.requestId;
  const disabled = disabledReason || (busyId && '正在提交审批，请稍候');
  const button = (label: string, decision: 'allow' | 'deny', scope: AiApproveScope, style: string) =>
    canDecide(request, decision, scope)
      ? `<button type="button" class="ghost sm ${style}" data-approve-request="${esc(request.requestId)}" data-approve-decision="${decision}" data-approve-scope="${scope}"${disabled ? ` disabled title="${esc(disabled)}"` : ''}>${label}</button>`
      : '';
  const actions = [
    button(request.kind === 'permissions' ? '本轮允许' : '允许一次', 'allow', 'once', 'primary'),
    button('本会话允许', 'allow', 'session', ''),
    button('拒绝', 'deny', 'once', 'danger'),
  ].join('');
  const client = esc(clientName(request.provider));
  const owner = request.source === 'desktop' ? `${client} 桌面端` : client;
  // Keep every character visible. Never use a preview or render commands as Markdown.
  const block = (label: string, value?: string) => value
    ? `<div class="ai-approval-block"><span>${label}</span><pre class="mono" dir="ltr">${esc(value)}</pre></div>` : '';
  const time = new Date(request.time);
  const stamp = Number.isFinite(time.getTime()) ? time.toLocaleTimeString('zh-CN', { hour12: false }) : '';
  return `<div class="ai-approval" data-approval-request-id="${esc(request.requestId)}" data-approval-kind="${esc(request.kind)}" data-approval-method="${esc(request.method)}">
    <div class="ai-approval-top">
      <span class="ai-approval-kind">${esc(kinds[request.kind] || kinds.other)}</span>
      <span class="muted">${owner}</span><span class="spacer"></span><span class="muted tiny">${esc(stamp)}</span>
    </div>
    ${request.reason ? `<div class="ai-approval-summary">${esc(request.reason)}</div>` : ''}
    ${block('命令', request.command)}
    ${block('工作目录', request.cwd)}
    ${block('请求详情', request.details)}
    ${actions
      ? `<div class="ai-approval-actions">${actions}${busy ? '<span class="ai-approval-inflight">正在提交…</span>' : ''}</div>`
      : `<div class="ai-approval-gate">请在${request.source === 'desktop' ? ' ' + owner : '原客户端'}处理此请求，网页会自动同步结果。</div>`}
  </div>`;
}
