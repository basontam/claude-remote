# Loaded in the same namespace as the pinned Mac worker.
class MobileControl(Control):
    def open_menu(self, field, version, before_lines):
        if self.req.get('adoptOnly'):
            raise NativeOnly('选项菜单已经关闭')
        return super().open_menu(field, version, before_lines)

    def build_read_payload(self, lines, view, sample, hook, read_started):
        data = super().build_read_payload(lines, view, sample, hook, read_started)
        state = data['view']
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

Control = MobileControl
