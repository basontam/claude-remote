// ../src/main/agentHistory.ts
var shellRegistry = /* @__PURE__ */ new WeakMap();
function getShells(state) {
  let entry = shellRegistry.get(state);
  if (!entry) {
    entry = { tools: /* @__PURE__ */ new Set(), tasks: /* @__PURE__ */ new Set(), regularTools: /* @__PURE__ */ new Set() };
    shellRegistry.set(state, entry);
  }
  return entry;
}
function linkAgentPage(state, events) {
  const { agents, pendingAgentNotices, pendingAgentUpdates, agentStops } = state;
  const shells = getShells(state);
  const otherTools = /* @__PURE__ */ new Set();
  const startedAt = state.agentStartedAt ??= /* @__PURE__ */ new Map();
  for (const { id, time, agent, kind, name, tool, backgroundTaskId } of events) {
    if (agent && (agent.record === "spawn" || agent.record === "update" && agent.phase === "running")) {
      const stamp = Date.parse(time);
      if (Number.isFinite(stamp)) startedAt.set(agent.key, Math.min(startedAt.get(agent.key) ?? Infinity, stamp));
    }
    if (agent?.record === "spawn") {
      if (!agents.has(agent.key)) agents.set(agent.key, agent.childId || "");
      if (id.endsWith(":agent")) shells.regularTools.add(agent.key);
    }
    if (kind === "start" && tool) {
      otherTools.add(tool);
      shells.regularTools.add(tool);
      if (name === "TaskStop") agentStops.add(tool);
      if (name === "Bash") shells.tools.add(tool);
    }
    if (kind === "result" && backgroundTaskId) {
      shells.tasks.add(backgroundTaskId);
      if (tool) shells.tools.add(tool);
    }
  }
  const deferred = [];
  for (const [id, event] of pendingAgentUpdates) {
    const { agent, tool } = event;
    if (agent && agents.has(agent.key) || tool && (agents.has(tool) || agentStops.has(tool))) {
      deferred.push(event);
      pendingAgentUpdates.delete(id);
    } else if (tool && otherTools.has(tool)) pendingAgentUpdates.delete(id);
  }
  for (const { agent } of [...deferred, ...events]) {
    if (agent?.childId && agent.record !== "notice" && agents.get(agent.key) === "") agents.set(agent.key, agent.childId);
  }
  const byChild = /* @__PURE__ */ new Map();
  if (deferred.length || pendingAgentNotices.size || events.some((e) => e.agent?.record === "notice" || e.stoppedAgentTask)) {
    for (const [key, child] of agents) {
      if (child) byChild.set(child, byChild.has(child) ? null : key);
    }
  }
  function resolveNotice(event) {
    const agent = event.agent;
    const linked = agent.taskId ? byChild.get(agent.taskId) : void 0;
    const key = agents.has(agent.key) ? !linked || linked === agent.key ? agent.key : void 0 : linked;
    if (key && Date.parse(event.time) < (startedAt.get(key) ?? -Infinity)) return void 0;
    return key ? { ...event, agent: { ...agent, key } } : void 0;
  }
  const output = [];
  function appendNotice(event) {
    const linked = resolveNotice(event);
    if (linked) {
      output.push(linked);
      return;
    }
    const { key, taskId, phase, activity } = event.agent;
    const isShellNotice = !!key && shells.tools.has(key) || !!taskId && shells.tasks.has(taskId) || /^Background command\b/i.test(activity || "");
    if (isShellNotice) {
      output.push({
        id: `shell-notice:${event.id}`,
        kind: "shell-notice",
        time: event.time,
        cwd: event.cwd,
        text: "",
        shellNotice: {
          ...key ? { key } : {},
          ...taskId ? { taskId } : {},
          phase,
          ...activity ? { summary: activity } : {}
        }
      });
      return;
    }
    if ((taskId || key) && !agents.has(key)) {
      const slot = JSON.stringify([key, taskId, phase]);
      const previous = pendingAgentNotices.get(slot);
      if (!previous || event.time >= previous.time) pendingAgentNotices.set(slot, event);
      if (pendingAgentNotices.size > 256) pendingAgentNotices.delete(pendingAgentNotices.keys().next().value);
    }
  }
  function rememberUpdate(event) {
    pendingAgentUpdates.set(event.id, event);
    if (pendingAgentUpdates.size > 512) pendingAgentUpdates.delete(pendingAgentUpdates.keys().next().value);
  }
  function appendEvent(event, replay) {
    const { agent, tool } = event;
    if (agent?.record === "notice") {
      appendNotice(event);
    } else if (agent) {
      if (!agents.has(agent.key)) rememberUpdate(event);
      else if (agent.childId && agent.childId !== agents.get(agent.key)) {
        output.push({ ...event, agent: { ...agent, childId: void 0 } });
      } else output.push(event);
    } else if (event.kind === "result" && tool) {
      if (agents.has(tool)) {
        if (shells.regularTools.has(tool)) {
          if (!replay) output.push(event);
          return;
        }
        output.push({ ...event, id: `agent-result:${event.id}`, kind: "agent", agent: {
          key: tool,
          record: "update",
          phase: event.agentPhase ?? (event.failed ? "failed" : "unknown"),
          result: event.text
        } });
        return;
      }
      if (!replay) output.push(event);
      if (event.stoppedAgentTask && !event.failed && agentStops.has(tool)) {
        appendNotice({
          ...event,
          id: `${event.id}:agent-stop`,
          kind: "agent",
          text: "",
          agent: { key: "", taskId: event.stoppedAgentTask, record: "notice", phase: "stopped" }
        });
      } else if (!replay && !otherTools.has(tool)) {
        const { id, kind, time, cwd, text, failed, agentPhase, stoppedAgentTask } = event;
        rememberUpdate({ id, kind, time, cwd, text, tool, failed, agentPhase, stoppedAgentTask });
      }
    } else output.push(event);
  }
  for (const event of events) appendEvent(event, false);
  for (const event of deferred) appendEvent(event, true);
  for (const [key, event] of pendingAgentNotices) {
    const linked = resolveNotice(event);
    if (linked) {
      output.push(linked);
      pendingAgentNotices.delete(key);
    }
  }
  return output;
}

// ../src/renderer/utils/conversationWork.ts
function collectBackgroundShells(records) {
  const bashStarts = /* @__PURE__ */ new Map();
  const byTool = /* @__PURE__ */ new Map();
  const byTaskId = /* @__PURE__ */ new Map();
  for (const ev of records) {
    if (ev.kind === "start" && ev.name === "Bash" && ev.tool) {
      bashStarts.set(ev.tool, ev);
      if (ev.background) {
        const startedAt = ev.time ? Date.parse(ev.time) : NaN;
        const command = (ev.text || "").replace(/\s+/g, " ").trim();
        const label = (ev.description || command || "\u540E\u53F0 Shell").replace(/\s+/g, " ").trim();
        const item = {
          key: ev.tool,
          label,
          command,
          ...Number.isFinite(startedAt) ? { startedAt } : {},
          phase: "running"
        };
        byTool.set(ev.tool, item);
      }
      continue;
    }
    if (ev.kind === "result") {
      if (ev.tool) {
        const existing = byTool.get(ev.tool);
        if (existing) {
          if (ev.backgroundTaskId) {
            existing.taskId = ev.backgroundTaskId;
            byTaskId.set(ev.backgroundTaskId, existing);
          }
          if (ev.failed) existing.phase = "failed";
        } else if (ev.backgroundTaskId && !ev.failed) {
          const startEv = bashStarts.get(ev.tool);
          const startedAt = (startEv?.time ? Date.parse(startEv.time) : NaN) || (ev.time ? Date.parse(ev.time) : NaN);
          const command = (startEv?.text || "").replace(/\s+/g, " ").trim();
          const label = (startEv?.description || command || "\u540E\u53F0 Shell").replace(/\s+/g, " ").trim();
          const item = {
            key: ev.tool,
            taskId: ev.backgroundTaskId,
            label,
            command,
            ...Number.isFinite(startedAt) ? { startedAt } : {},
            phase: "running"
          };
          byTool.set(ev.tool, item);
          byTaskId.set(ev.backgroundTaskId, item);
        }
      }
      if (ev.stoppedShellTask && !ev.failed) {
        const stopped = byTaskId.get(ev.stoppedShellTask);
        if (stopped && stopped.phase === "running") stopped.phase = "stopped";
      }
      continue;
    }
    if (ev.kind === "shell-notice" && ev.shellNotice) {
      const target = (ev.shellNotice.taskId ? byTaskId.get(ev.shellNotice.taskId) : void 0) ?? (ev.shellNotice.key ? byTool.get(ev.shellNotice.key) : void 0);
      if (target && target.phase === "running") {
        if (ev.shellNotice.phase === "completed" || ev.shellNotice.phase === "failed" || ev.shellNotice.phase === "stopped") {
          target.phase = ev.shellNotice.phase;
        }
      }
      continue;
    }
    if (ev.kind === "agent" && ev.agent?.record === "notice") {
      const target = (ev.agent.taskId ? byTaskId.get(ev.agent.taskId) : void 0) ?? (ev.agent.key ? byTool.get(ev.agent.key) : void 0);
      if (target && target.phase === "running") {
        if (ev.agent.phase === "completed" || ev.agent.phase === "failed" || ev.agent.phase === "stopped") {
          target.phase = ev.agent.phase;
        }
      }
    }
  }
  return Array.from(byTool.values());
}

// ../src/renderer/utils/sessionFooter.ts
var modeText = "(auto|manual|accept edits|plan|bypass permissions|don[\u2019']t ask)(?: mode)? on\\b";
var modeMarker = "[\u23F5\u23F8\u23E9\u25B6\u25BA]+\\s*";
var footerMode = new RegExp("^" + modeMarker + modeText, "i");

// ../src/renderer/utils/terminalPreview.ts
var livePrimaryMetric = "(?:(?:\\d+\\s*h\\s*)?(?:\\d+\\s*m\\s*)?\\d+(?:\\.\\d+)?\\s*s|\\d+\\s*[hm]|[\u2193\u2191]\\s*\\d+(?:\\.\\d+)?\\s*[kKmM]?\\s*tokens?|\\d+\\s+tool\\s+uses?|(?:still\\s+)?running|in\\s+background|ctrl\\+o\\s+to\\s+expand)(?:\\.\\.\\.|\u2026)?";
var liveSecondaryMetric = `(?:${livePrimaryMetric}|\\d+(?:\\.\\d+)?\\s*[kKmM]?\\s*tokens?|thought\\s+for\\s+[^\xB7]+)`;
var liveTimedMetricSuffix = new RegExp(`\\s+\xB7\\s+${livePrimaryMetric}(?:\\s+\xB7\\s+${liveSecondaryMetric})*\\s*$`, "iu");
var liveTimedTaskLine = new RegExp(`^[^\u3002\uFF01\uFF1F!?\\r\\n]{1,160}${liveTimedMetricSuffix.source}`, "iu");
var transientFocusGerund = /^[A-Z][a-z]{2,}ing\b/;
var nonActionFocusWord = /^(?:Everything|Something|Nothing|Anything|During|Morning|Evening|According|Regarding|Warning)\b/;
var transientFocusNonProse = /[\r\n]|```|^\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s)|[。！？；：!?]|\|.*\|/;
var cjkFocusChar = /[\u3400-\u9fff\uf900-\ufaff]/;
function normalizeLiveFocusPhrase(text) {
  return text.trim().replace(liveTimedMetricSuffix, "").trim();
}
function isTransientFocusPhrase(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (liveTimedTaskLine.test(trimmed)) return true;
  if (trimmed.length > 140) return false;
  if (transientFocusNonProse.test(trimmed) || cjkFocusChar.test(trimmed)) return false;
  const endsWithEllipsis = /(?:\.\.\.|…)$/.test(trimmed);
  if (!endsWithEllipsis && /\.\s*$/.test(trimmed)) return false;
  if (nonActionFocusWord.test(trimmed)) return false;
  const words = trimmed.replace(/(?:\.\.\.|…)$/, "").trim().split(/\s+/);
  if (words.length < 2 || words.length > 18) return false;
  return transientFocusGerund.test(trimmed);
}

// ../src/shared/conversation.ts
function terminalAgentPhase(phase) {
  return phase === "completed" || phase === "failed" || phase === "stopped";
}

// tools/mobile/agentActivity.ts
function linkTranscriptRecords(records) {
  const agents = /* @__PURE__ */ new Map();
  for (const { agent } of records) {
    if (!agent?.key) continue;
    if (agent.record === "update" || agent.record === "link") {
      if (agent.childId) agents.set(agent.key, agent.childId);
      else if (!agents.has(agent.key)) agents.set(agent.key, "");
    }
  }
  const events = linkAgentPage(
    { agents, pendingAgentNotices: /* @__PURE__ */ new Map(), pendingAgentUpdates: /* @__PURE__ */ new Map(), agentStops: /* @__PURE__ */ new Set() },
    records
  );
  return { events, agents };
}
function activeAgentInfo(records, terminalIdle = false) {
  if (!records.some((e) => e.kind === "agent")) return null;
  const { events, agents } = linkTranscriptRecords(records);
  const phases = /* @__PURE__ */ new Map();
  const names = /* @__PURE__ */ new Map();
  const activities = /* @__PURE__ */ new Map();
  const labels = /* @__PURE__ */ new Map();
  const starts = /* @__PURE__ */ new Map();
  const children = /* @__PURE__ */ new Map();
  for (const [k, c] of agents) {
    if (c) children.set(k, c);
  }
  for (const event of events) {
    const { agent } = event;
    if (!agent) continue;
    if (agent.childId && !children.has(agent.key)) children.set(agent.key, agent.childId);
    if (agent.record === "link") continue;
    if (agent.name) names.set(agent.key, agent.name.trim().replace(/\s+/g, " "));
    if (agent.activity) activities.set(agent.key, agent.activity.trim().replace(/\s+/g, " "));
    if (agent.activity || agent.name) labels.set(agent.key, (agent.activity || agent.name).trim().replace(/\s+/g, " "));
    const ts = event.time ? Date.parse(event.time) : NaN;
    if (Number.isFinite(ts) && (!starts.has(agent.key) || ts < starts.get(agent.key))) starts.set(agent.key, ts);
    const prev = phases.get(agent.key);
    const terminal = prev ? terminalAgentPhase(prev.phase) : false;
    if (!terminal || terminalAgentPhase(agent.phase) && (prev?.time == null || Number.isFinite(ts) && ts >= prev.time)) {
      phases.set(agent.key, { phase: agent.phase, time: Number.isFinite(ts) ? ts : void 0 });
    }
  }
  const active = [...phases].filter(([key, entry]) => terminalIdle ? entry.phase === "running" && !!children.get(key) : entry.phase === "running" || entry.phase === "queued");
  if (!active.length) return null;
  const status = active.some(([, entry]) => entry.phase === "running") ? "\u5DE5\u4F5C\u4E2D" : "\u5DF2\u8C03\u5EA6";
  const name = labels.get(active[0][0]) || "";
  let earliest = Infinity;
  const activeAgents = [];
  const items = [];
  for (const [key, entry] of active) {
    const t = starts.get(key);
    if (t && t < earliest) earliest = t;
    const childId = children.get(key);
    activeAgents.push(childId ? { key, childId } : { key });
    const agentName = names.get(key) || labels.get(key) || "\u5B50\u667A\u80FD\u4F53";
    const agentActivity = activities.get(key);
    items.push({
      key,
      name: agentName,
      ...agentActivity && agentActivity !== agentName ? { activity: agentActivity } : {},
      startedAt: t && Number.isFinite(t) ? t : 0,
      phase: entry.phase
    });
  }
  const label = (active.length > 1 ? active.length + " \u4E2A\u5B50 Agent " : "\u5B50 Agent ") + status + (name ? " \xB7 " + name : "");
  return {
    label,
    count: active.length,
    name,
    status,
    startedAt: Number.isFinite(earliest) ? earliest : 0,
    activeAgents,
    items
  };
}
function activeBackgroundShellInfo(records) {
  if (!records.some((e) => e.kind === "start" && e.name === "Bash" && e.background || e.kind === "result" && Boolean(e.backgroundTaskId))) {
    return null;
  }
  const { events } = linkTranscriptRecords(records);
  const running = collectBackgroundShells(events).filter((item) => item.phase === "running");
  if (!running.length) return null;
  let earliest = Infinity;
  const items = running.map((item) => {
    const ts = item.startedAt && Number.isFinite(item.startedAt) ? item.startedAt : 0;
    if (ts > 0 && ts < earliest) earliest = ts;
    return {
      key: item.key,
      ...item.taskId ? { taskId: item.taskId } : {},
      label: item.label,
      command: item.command,
      startedAt: ts,
      phase: item.phase
    };
  });
  const firstLabel = items[0].label || "\u540E\u53F0\u7EC8\u7AEF";
  const label = items.length > 1 ? `${items.length} \u4E2A\u540E\u53F0\u7EC8\u7AEF\u8FD0\u884C\u4E2D \xB7 ${firstLabel}` : `\u540E\u53F0\u7EC8\u7AEF\u8FD0\u884C\u4E2D \xB7 ${firstLabel}`;
  return {
    label,
    count: items.length,
    name: firstLabel,
    startedAt: Number.isFinite(earliest) ? earliest : 0,
    items
  };
}
function activeAgentRefs(records) {
  return activeAgentInfo(records)?.activeAgents ?? [];
}
function activeAgentLabel(records) {
  return activeAgentInfo(records)?.label ?? "";
}
export {
  activeAgentInfo,
  activeAgentLabel,
  activeAgentRefs,
  activeBackgroundShellInfo,
  isTransientFocusPhrase,
  normalizeLiveFocusPhrase
};
