# Loaded in the same namespace as the pinned Mac worker.
class MobileControl(Control):
    def open_menu(self, field, version, before_lines):
        if self.req.get('adoptOnly'):
            raise NativeOnly('选项菜单已经关闭')
        return super().open_menu(field, version, before_lines)

    def attach_snapshot(self, reply, lines, view, focused_effort=None):
        if self.req.get('field') == 'effort' and reply.get('receipt') in EFFORTS:
            view = dict(view, effort=reply['receipt'])
        return super().attach_snapshot(reply, lines, view, focused_effort)

    def build_read_payload(self, lines, view, sample, hook, read_started, focused_effort=None):
        data = super().build_read_payload(lines, view, sample, hook, read_started, focused_effort)
        state = data['view']
        if state.get('model') and state.get('generation'):
            self.merge_effort(data, sample, read_started)
        if self.clients > 1 and self.peers_quiet:
            peers = sorted((peer['pid'], peer['activity']) for peer in self.peers)
            data['peerRevision'] = hashlib.sha256(json.dumps(peers).encode()).hexdigest()
        expected = self.req.get('expectedDraft')
        if isinstance(expected, str) and self.foreground_input and state['phase'] in ('draft', 'unknown'):
            _, y = self.cursor
            if 0 < y < len(lines) - 1:
                bottom = lines[y+1]
                footer = has_native_footer_evidence(lines[y+2:])
                top = next((i for i in range(y-1, -1, -1)
                            if is_prompt_top(lines[i], bottom, self.session_name, footer)), -1)
                data['draftMatches'] = top >= 0 and draft_echo_matches(lines, self.cursor, expected, top)
        if (state['phase'] not in ('idle', 'draft', 'busy') and
                not state.get('openMenuField') and not state.get('pendingApprovalCount')):
            data['promptLines'] = lines[-100:]
            styled = getattr(self, 'last_styled', None)
            if isinstance(styled, list) and styled:
                # 保留与 lines 对齐的尾部 ANSI 样式行，供 parseTabBar 精准识别高亮激活页签。
                data['promptStyledLines'] = styled[:len(lines)][-100:]
        return data

    def merge_effort(self, data, sample, now):
        # Mobile reads run in separate processes. Only reuse proof for this generation and model.
        state = data['view']
        model = model_name(state['model'])
        previous = self.confirmation()
        same = previous and model_name(previous['model']) == model
        since = state['modelSince']
        level, at = state.get('effort'), state.get('effortSampledAt', 0)
        if (same and previous.get('effort') in EFFORTS
                and since <= previous.get('effortAt', 0) <= now * 1000 and previous['effortAt'] > at):
            level, at = previous['effort'], previous['effortAt']
        ts = sample_time(sample, self.req['sid'])
        if (sample.get('sid') == self.req['sid'] and sample.get('effort') in EFFORTS
                and isinstance(sample.get('model'), str) and model_name(sample['model']) == model
                and type(ts) in (int, float) and since <= ts * 1000 <= now * 1000 and ts * 1000 > at):
            level, at = sample['effort'], ts * 1000
        if level in EFFORTS:
            state.update(effort=level, effortSampledAt=at)
        if same or (self.req.get('field') == 'effort' and self.req['op'] in ('select', 'apply') and level):
            proof = dict(model=state['model'], generation=state['generation'], at=since / 1000)
            if level in EFFORTS:
                proof.update(effort=level, effortAt=at)
            data['confirmation'] = proof

Control = MobileControl
