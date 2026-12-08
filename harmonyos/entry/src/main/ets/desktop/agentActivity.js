// ../src/main/agentHistory.ts
function linkAgentPage(state, events) {
  const { agents, pendingAgentNotices, pendingAgentUpdates, agentStops } = state;
  const otherTools = /* @__PURE__ */ new Set();
  for (const { agent, kind, name, tool } of events) {
    if (agent?.record === "spawn" && !agents.has(agent.key)) agents.set(agent.key, "");
    if (kind === "start" && tool) {
      otherTools.add(tool);
      if (name === "TaskStop") agentStops.add(tool);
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
    return key ? { ...event, agent: { ...agent, key } } : void 0;
  }
  const output = [];
  function appendNotice(event) {
    const linked = resolveNotice(event);
    if (linked) {
      output.push(linked);
      return;
    }
    const { key, taskId, phase } = event.agent;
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

// ../src/shared/conversation.ts
function terminalAgentPhase(phase) {
  return phase === "completed" || phase === "failed" || phase === "stopped";
}

// tools/mobile/agentActivity.ts
function activeAgentInfo(records) {
  if (!records.some((e) => e.kind === "agent")) return null;
  const agents = /* @__PURE__ */ new Map();
  for (const { agent } of records) {
    if (!agent?.key) continue;
    if (agent.record === "update" || agent.record === "link") {
      if (agent.childId) agents.set(agent.key, agent.childId);
      else if (!agents.has(agent.key)) agents.set(agent.key, "");
    }
  }
  const events = linkAgentPage({ agents, pendingAgentNotices: /* @__PURE__ */ new Map(), pendingAgentUpdates: /* @__PURE__ */ new Map(), agentStops: /* @__PURE__ */ new Set() }, records);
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
  const active = [...phases].filter(([, entry]) => entry.phase === "running" || entry.phase === "queued");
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
function activeAgentRefs(records) {
  return activeAgentInfo(records)?.activeAgents ?? [];
}
function activeAgentLabel(records) {
  return activeAgentInfo(records)?.label ?? "";
}
export {
  activeAgentInfo,
  activeAgentLabel,
  activeAgentRefs
};
