import type { Screen, Menu, ControlData } from './Remote';

export function settingTitle(field: string): string {
  return field === 'model' ? '选择模型' : field === 'effort' ? '思考强度' : '权限模式';
}

export function settingLabel(field: string, value: string): string {
  if (!value) return '默认';
  if (field === 'model') return value;
  const effort: Record<string, string> = { 'low':'低', 'medium':'中', 'high':'高', 'xhigh':'超高', 'max':'最高' };
  const mode: Record<string, string> = {
    'default':'默认', 'manual':'手动审批', 'acceptEdits':'接受编辑', 'plan':'计划',
    'auto':'自动', 'bypassPermissions':'完全访问', 'dontAsk':'免询问'
  };
  return (field === 'effort' ? effort[value] : mode[value]) || value;
}

export function settingMenu(view: Screen): string {
  const field = view.openMenuField;
  if (view.phase === 'approval' || view.pendingApprovalCount) return '';
  return field === 'model' || field === 'effort' ? field : '';
}

export function settingHint(view: Screen, field: string, exclusive: boolean): string {
  if (!view.phase) return '正在读取远端状态，请稍后重试。';
  if (!exclusive && !view.canControl) return '其他客户端正在使用终端，暂时无法切换。';
  if (view.pendingApprovalCount || view.phase === 'approval') return '请先处理待审批事项。';
  const open = settingMenu(view);
  if (open) return open === field ? '' : '请先完成' + (open === 'model' ? '模型' : '思考强度') + '选择。';
  if (view.phase === 'busy' || view.nativeInput === 'busy') return 'Claude 正在工作，本轮结束后可切换。';
  if (view.phase === 'draft' || view.nativeInput === 'draft') return '请先处理终端中未提交的输入。';
  if (view.phase !== 'idle') return '请先处理远端待确认事项。';
  if (field === 'mode' && (!view.mode || view.canCycle === false)) return '当前终端暂不支持切换权限模式。';
  return '';
}

export function modeChoices(view: Screen): string[] {
  const known = view.availableModes;
  if (known && known.length) return known;
  return [view.mode === 'manual' ? 'manual' : 'default','acceptEdits','plan','auto','bypassPermissions'];
}

// 只保存展示信息，不复用终端光标、导航序号或旧菜单的 revision。
interface SavedOptions {
  at: number;
  scope: string;
  model: string;
  choices: string[];
  modelTypes?: string[];
}

export function saveOptions(data: ControlData, view: Screen): string {
  const menu = data.menu;
  if (!menu?.choices.length) return '';
  const saved: SavedOptions = { at:Date.now(), scope:data.scope || view.catalogScope || '',
    model:data.model || view.model || '', choices:menu.choices, modelTypes:menu.modelTypes };
  return JSON.stringify(saved);
}

export function readOptions(raw: string, field: string, view: Screen): ControlData {
  if (!raw || view.phase !== 'idle' || view.openMenuField) return {};
  try {
    const saved = JSON.parse(raw) as SavedOptions;
    const age = Date.now() - saved.at;
    if (!Number.isFinite(age) || age < 0 || age >= 30*86400000 ||
        (view.catalogScope && saved.scope && saved.scope !== view.catalogScope) ||
        (field === 'effort' && saved.model !== (view.model || '')) ||
        !Array.isArray(saved.choices) || !saved.choices.length || saved.choices.length > 24 ||
        !saved.choices.every((s:string) => typeof s === 'string' && !!s && s.length <= 80)) return {};
    const current = field === 'model' ? view.model : view.effort;
    const checked = current ? saved.choices.indexOf(current) : -1;
    const menu: Menu = { choices:saved.choices, modelTypes:saved.modelTypes, checked:checked };
    return { menu:menu, model:saved.model, scope:saved.scope };
  } catch { return {}; }
}
