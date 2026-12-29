window.__ModuleLoader__.load({
  id: '@local/dsh-dingtalk-multi',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React

    const CSS = `
      .dtm-page { display:flex; width:100%; height:100%; min-width:0; min-height:0; overflow:hidden; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); font-size:14px; line-height:1.6; }
      .dtm-scroll { flex:1; min-width:0; min-height:0; overflow:auto; scrollbar-gutter:stable; }
      .dtm-content { max-width:960px; margin:0 auto; padding:0 clamp(24px,4vw,48px) 56px; }
      .dtm-head { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:16px; padding-top:28px; margin-bottom:28px; }
      [data-platform='darwin'] .dtm-head { padding-top:calc(28px + var(--dsh-frame-top-clearance, 0px)); }
      .dtm-head h1 { margin:0; font-size:20px; line-height:28px; font-weight:500; }
      .dtm-sub { margin:4px 0 0; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); }
      .dtm-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:32px; padding:0 12px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; cursor:pointer; }
      .dtm-btn:hover { background:var(--dsw-alias-bg-layer-2); }
      .dtm-btn:disabled { opacity:.5; cursor:default; }
      .dtm-btn-primary { border-color:transparent; background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); }
      .dtm-btn-primary:hover { background:var(--dsw-alias-button-primary-hover); }
      .dtm-btn-danger { color:var(--dsw-alias-state-error-primary); }
      .dtm-btn-sm { height:28px; padding:0 10px; font-size:12px; }
      .dtm-list { display:flex; flex-direction:column; gap:10px; margin:0; padding:0; list-style:none; }
      .dtm-card { border:0.5px solid var(--dsw-alias-border-l1); border-radius:14px; background:var(--dsw-alias-bg-layer-1); padding:16px 18px; }
      .dtm-card-head { display:flex; align-items:flex-start; gap:12px; }
      .dtm-avatar { flex:none; display:inline-flex; align-items:center; justify-content:center; width:42px; height:42px; border-radius:12px; background:var(--dsw-specific-sidebar-fill); color:var(--dsw-alias-brand-primary); }
      .dtm-card-main { flex:1; min-width:0; }
      .dtm-title { display:flex; flex-wrap:wrap; align-items:center; gap:8px; font-size:15px; font-weight:500; }
      .dtm-appkey { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; color:var(--dsw-alias-label-secondary); }
      .dtm-badge { display:inline-flex; align-items:center; gap:5px; padding:1px 8px; border-radius:999px; background:var(--dsw-specific-sidebar-fill); font-size:12px; color:var(--dsw-alias-label-secondary); }
      .dtm-dot { width:7px; height:7px; border-radius:50%; background:var(--dsw-alias-state-idle-primary); }
      .dtm-dot-running { background:var(--dsw-alias-state-success-primary); }
      .dtm-dot-connecting { background:var(--dsw-alias-state-warn-primary); }
      .dtm-dot-error, .dtm-dot-missing-secret { background:var(--dsw-alias-state-error-primary); }
      .dtm-meta { display:grid; grid-template-columns:88px minmax(0,1fr); gap:4px 12px; margin-top:12px; font-size:13px; }
      .dtm-meta dt { color:var(--dsw-alias-label-secondary); }
      .dtm-meta dd { margin:0; min-width:0; overflow-wrap:anywhere; }
      .dtm-persona { white-space:pre-wrap; color:var(--dsw-alias-label-secondary); }
      .dtm-actions { display:flex; flex:none; gap:8px; }
      .dtm-empty { padding:48px 20px; text-align:center; border:0.5px dashed var(--dsw-alias-border-l2); border-radius:14px; color:var(--dsw-alias-label-secondary); }
      .dtm-empty h2 { margin:0 0 6px; font-size:16px; font-weight:500; color:var(--dsw-alias-label-primary); }
      .dtm-empty p { margin:0 0 16px; font-size:13px; }
      .dtm-notice { margin:0 0 16px; padding:10px 14px; border-radius:10px; background:var(--dsw-specific-sidebar-fill); color:var(--dsw-alias-label-secondary); font-size:13px; }
      .dtm-error { margin:0 0 16px; padding:10px 14px; border-radius:10px; background:var(--dsw-specific-sidebar-fill); color:var(--dsw-alias-state-error-primary); font-size:13px; white-space:pre-wrap; }
      .dtm-form { margin:0 0 22px; padding:18px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:14px; background:var(--dsw-alias-bg-layer-1); }
      .dtm-form h2 { margin:0 0 14px; font-size:16px; font-weight:500; }
      .dtm-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px 18px; }
      @media (max-width:720px) { .dtm-grid { grid-template-columns:1fr; } }
      .dtm-field { display:flex; flex-direction:column; gap:6px; min-width:0; }
      .dtm-field-wide { grid-column:1 / -1; }
      .dtm-label { font-size:12px; color:var(--dsw-alias-label-secondary); }
      .dtm-input, .dtm-select, .dtm-textarea { width:100%; box-sizing:border-box; border:0.5px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; padding:7px 10px; outline:none; }
      .dtm-input:focus, .dtm-select:focus, .dtm-textarea:focus { border-color:var(--dsw-alias-brand-primary); }
      .dtm-textarea { min-height:96px; resize:vertical; line-height:1.6; }
      .dtm-check { display:flex; align-items:center; gap:8px; font-size:13px; }
      .dtm-form-foot { display:flex; justify-content:flex-end; gap:8px; margin-top:18px; }
      .dtm-hint { font-size:12px; color:var(--dsw-alias-label-secondary); }
      .dtm-mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; }
    `

    const STATUS_LABEL = {
      running: '在线',
      connecting: '连接中',
      disconnected: '已断开',
      error: '连接失败',
      'missing-secret': '缺少密钥',
      disabled: '已停用',
    }

    // 始终用同源相对路径：Web 端走当前 http(s) origin，Desktop 端
    // dsh-app://app 由协议处理器转发到 Host（带认证）。不要用
    // __DSH_TRANSPORT__.streamBaseUrl 拼绝对地址，否则会跨源触发 CORS。
    function apiUrl(path) {
      return path
    }

    function RobotIcon({ size = 22 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 3, y: 6, width: 18, height: 13, rx: 4, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('circle', { cx: 9, cy: 12.5, r: 1.25, fill: 'currentColor' }),
        h('circle', { cx: 15, cy: 12.5, r: 1.25, fill: 'currentColor' }),
        h('path', { d: 'M9 16c2 1.4 4 1.4 6 0', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M12 6V3.5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
        h('circle', { cx: 12, cy: 3, r: 1.2, fill: 'currentColor' }),
      )
    }

    function Icon({ size }) {
      return h(RobotIcon, { size })
    }

    function shortId(id) {
      const text = String(id || '')
      return text.length > 22 ? `${text.slice(0, 12)}…${text.slice(-6)}` : text
    }

    function samePath(a, b) {
      const norm = value => String(value || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
      return norm(a) === norm(b)
    }

    function Page() {
      const [data, setData] = useState(null)
      const [loadError, setLoadError] = useState('')
      const [notice, setNotice] = useState('')
      const [form, setForm] = useState(null)
      const [customWorkspace, setCustomWorkspace] = useState(false)
      const [saving, setSaving] = useState(false)
      const [formError, setFormError] = useState('')

      const load = useCallback(async () => {
        try {
          const response = await fetch(apiUrl('/api/dingtalk-multi/state'), { cache: 'no-store' })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
          setData(body)
          setLoadError('')
        } catch (error) {
          setLoadError(error instanceof Error ? error.message : String(error))
        }
      }, [])

      useEffect(() => {
        void load()
        const timer = setInterval(() => { void load() }, 3000)
        return () => clearInterval(timer)
      }, [load])

      const workspaces = data?.workspaces ?? []
      const robots = data?.robots ?? []
      const sessions = data?.sessions ?? []

      const openAdd = useCallback(() => {
        const first = workspaces[0]?.path ?? ''
        setForm({
          id: '', name: '', appKey: '', secret: '', workspace: first, sessionId: '',
          persona: '', enabled: true,
          maxMediaMB: 20, maxMediaItems: 10, guardRules: '', guardMode: 'strict', sessionScope: 'per-user',
        })
        setCustomWorkspace(workspaces.length === 0)
        setFormError('')
        setNotice('')
      }, [workspaces])

      const openEdit = useCallback((robot) => {
        setForm({
          id: robot.id, name: robot.name || '', appKey: robot.appKey || '', secret: '',
          workspace: robot.workspace || '', sessionId: robot.sessionId || '',
          persona: robot.persona || '', enabled: robot.enabled !== false,
          maxMediaMB: Math.round((robot.maxMediaBytes || 20 * 1024 * 1024) / 1024 / 1024),
          maxMediaItems: robot.maxMediaItems || 10,
          guardRules: Array.isArray(robot.guardRules) ? robot.guardRules.join('\n') : '',
          guardMode: robot.guardMode === 'soft' ? 'soft' : 'strict',
          sessionScope: robot.sessionScope === 'shared' ? 'shared' : 'per-user',
        })
        setCustomWorkspace(!workspaces.some(w => samePath(w.path, robot.workspace)))
        setFormError('')
        setNotice('')
      }, [workspaces])

      const closeForm = useCallback(() => { setForm(null); setFormError('') }, [])

      const patch = useCallback((key, value) => {
        setForm(current => ({ ...current, [key]: value }))
      }, [])

      const save = useCallback(async () => {
        if (!form) return
        setSaving(true)
        setFormError('')
        try {
          const response = await fetch(apiUrl('/api/dingtalk-multi/robot'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...form,
              maxMediaBytes: Math.max(1, Math.min(50, Number(form.maxMediaMB) || 20)) * 1024 * 1024,
              maxMediaItems: Math.max(1, Math.min(20, Number(form.maxMediaItems) || 10)),
              guardRules: String(form.guardRules ?? '').trim(),
              guardMode: form.guardMode,
              sessionScope: form.sessionScope,
            }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
          setForm(null)
          setNotice('已保存，插件正在重载连接…')
          setTimeout(() => { void load() }, 1200)
        } catch (error) {
          setFormError(error instanceof Error ? error.message : String(error))
        } finally {
          setSaving(false)
        }
      }, [form, load])

      const remove = useCallback(async (robot) => {
        if (!window.confirm(`删除机器人「${robot.name || robot.id}」？其绑定会话不会被删除。`)) return
        setNotice('')
        try {
          const response = await fetch(apiUrl('/api/dingtalk-multi/remove'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: robot.id }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok || body.ok === false) throw new Error(body.error || `HTTP ${response.status}`)
          setNotice('已删除，插件正在重载连接…')
          setTimeout(() => { void load() }, 1200)
        } catch (error) {
          setNotice(`删除失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }, [load])

      const filteredSessions = useMemo(() => {
        if (!form?.workspace) return sessions
        return sessions.filter(session => samePath(session.cwd, form.workspace))
      }, [form?.workspace, sessions])

      const sessionOptions = useMemo(() => {
        const list = filteredSessions.slice()
        if (form?.sessionId && !list.some(s => s.id === form.sessionId)) {
          const known = sessions.find(s => s.id === form.sessionId)
          list.unshift(known || { id: form.sessionId, cwd: '', title: '' })
        }
        return list
      }, [filteredSessions, form?.sessionId, sessions])

      const formView = form ? h('section', { className: 'dtm-form', 'aria-label': form.id ? '编辑机器人' : '添加机器人' },
        h('h2', null, form.id ? '编辑机器人' : '添加机器人'),
        h('div', { className: 'dtm-grid' },
          h('label', { className: 'dtm-field' },
            h('span', { className: 'dtm-label' }, '名称'),
            h('input', { className: 'dtm-input', value: form.name, placeholder: '例如：销售助手',
              onChange: event => patch('name', event.target.value) }),
          ),
          h('label', { className: 'dtm-field' },
            h('span', { className: 'dtm-label' }, 'AppKey / Client ID'),
            h('input', { className: 'dtm-input dtm-mono', value: form.appKey, placeholder: 'dingxxxxxxxx',
              onChange: event => patch('appKey', event.target.value) }),
          ),
          h('label', { className: 'dtm-field' },
            h('span', { className: 'dtm-label' }, form.id ? 'AppSecret（留空保持不变）' : 'AppSecret / Client Secret'),
            h('input', { className: 'dtm-input', type: 'password', value: form.secret, autoComplete: 'new-password',
              placeholder: form.id ? '不修改则留空' : '机器人应用密钥',
              onChange: event => patch('secret', event.target.value) }),
          ),
          h('label', { className: 'dtm-field' },
            h('span', { className: 'dtm-label' }, '工作区'),
            h('select', { className: 'dtm-select', value: customWorkspace ? '__custom__' : form.workspace,
              onChange: event => {
                if (event.target.value === '__custom__') { setCustomWorkspace(true); return }
                setCustomWorkspace(false)
                patch('workspace', event.target.value)
              } },
              workspaces.map(workspace => h('option', { key: workspace.id, value: workspace.path },
                `${workspace.title} — ${workspace.path}`)),
              h('option', { value: '__custom__' }, '自定义路径…'),
            ),
          ),
          customWorkspace ? h('label', { className: 'dtm-field dtm-field-wide' },
            h('span', { className: 'dtm-label' }, '工作区绝对路径'),
            h('input', { className: 'dtm-input', value: form.workspace, placeholder: 'D:\\work\\project',
              onChange: event => patch('workspace', event.target.value) }),
          ) : null,
          h('label', { className: 'dtm-field dtm-field-wide' },
            h('span', { className: 'dtm-label' }, '会话'),
            h('select', { className: 'dtm-select', value: form.sessionId,
              onChange: event => patch('sessionId', event.target.value) },
              h('option', { value: '' }, '自动创建专属会话（首次收到消息时）'),
              sessionOptions.map(session => h('option', { key: session.id, value: session.id },
                `${session.title || shortId(session.id)} — ${session.cwd || '未知工作区'}`)),
            ),
            h('span', { className: 'dtm-hint' }, '选择已有会话会直接写入该会话；留空则为这个机器人在所选工作区创建一个独立会话。'),
          ),
          h('label', { className: 'dtm-field dtm-field-wide' },
            h('span', { className: 'dtm-label' }, '人设'),
            h('textarea', { className: 'dtm-textarea', value: form.persona,
              placeholder: '例如：你是公司的销售助理，回答简洁、先给结论，再给依据。',
              onChange: event => patch('persona', event.target.value) }),
            h('span', { className: 'dtm-hint' }, '人设会作为系统提示词只注入这个机器人绑定的会话。'),
          ),
          h('label', { className: 'dtm-field' },
            h('span', { className: 'dtm-label' }, '单附件上限（MB）'),
            h('input', { className: 'dtm-input', type: 'number', min: 1, max: 50, value: form.maxMediaMB,
              onChange: event => patch('maxMediaMB', event.target.value) }),
          ),
          h('label', { className: 'dtm-field' },
            h('span', { className: 'dtm-label' }, '单条消息附件数上限'),
            h('input', { className: 'dtm-input', type: 'number', min: 1, max: 20, value: form.maxMediaItems,
              onChange: event => patch('maxMediaItems', event.target.value) }),
          ),
          h('label', { className: 'dtm-field dtm-field-wide' },
            h('span', { className: 'dtm-label' }, '会话隔离'),
            h('select', { className: 'dtm-select', value: form.sessionScope,
              onChange: event => patch('sessionScope', event.target.value) },
              h('option', { value: 'per-user' }, '按钉钉用户隔离（每个用户独立会话，默认）'),
              h('option', { value: 'shared' }, '所有用户共用一个会话（旧行为）'),
            ),
            h('span', { className: 'dtm-hint' }, '选择「已有会话」时始终使用该固定会话；留空自动创建时按此设置决定是否为每位用户创建独立会话。'),
          ),
          h('label', { className: 'dtm-field dtm-field-wide' },
            h('span', { className: 'dtm-label' }, '附加规则执行方式'),
            h('select', { className: 'dtm-select', value: form.guardMode,
              onChange: event => patch('guardMode', event.target.value) },
              h('option', { value: 'strict' }, '硬拦截（默认：范围类规则直接拒绝，不调用模型）'),
              h('option', { value: 'soft' }, '仅提示词（只写入系统提示词，由模型自行遵守）'),
            ),
          ),
          h('label', { className: 'dtm-field dtm-field-wide' },
            h('span', { className: 'dtm-label' }, '附加安全规则（每行一条，可选）'),
            h('textarea', { className: 'dtm-textarea', value: form.guardRules,
              placeholder: '例如：不回答任何关于账号、订单以外的问题。',
              onChange: event => patch('guardRules', event.target.value) }),
            h('span', { className: 'dtm-hint' }, '内置规则始终生效；范围类附加规则（如「不回答任何关于账号，店铺以外的问题」「只回答账号、店铺相关问题」）会在入站硬拦截，不调用模型。'),
          ),
          h('label', { className: 'dtm-check' },
            h('input', { type: 'checkbox', checked: form.enabled,
              onChange: event => patch('enabled', event.target.checked) }),
            h('span', null, '启用这个机器人'),
          ),
        ),
        formError ? h('div', { className: 'dtm-error', role: 'alert', style: { marginTop: '14px' } }, formError) : null,
        h('div', { className: 'dtm-form-foot' },
          h('button', { type: 'button', className: 'dtm-btn', onClick: closeForm, disabled: saving }, '取消'),
          h('button', { type: 'button', className: 'dtm-btn dtm-btn-primary', onClick: save, disabled: saving },
            saving ? '保存中…' : '保存'),
        ),
      ) : null

      const listView = data === null
        ? h('div', { className: 'dtm-empty' }, loadError ? `加载失败：${loadError}` : '正在加载机器人…')
        : robots.length === 0
          ? h('div', { className: 'dtm-empty' },
            h('h2', null, '还没有钉钉机器人'),
            h('p', null, '添加一个钉钉企业内部机器人，为它指定工作区、会话和人设。'),
            h('button', { type: 'button', className: 'dtm-btn dtm-btn-primary', onClick: openAdd }, '添加机器人'),
          )
          : h('ul', { className: 'dtm-list', 'aria-label': '钉钉机器人列表' },
            robots.map(robot => {
              const status = robot.status || { kind: robot.enabled === false ? 'disabled' : 'connecting' }
              const statusLabel = STATUS_LABEL[status.kind] || status.kind
              const sessionId = robot.sessionId || status.sessionId || '首次消息时自动创建'
              return h('li', { key: robot.id, className: 'dtm-card' },
                h('div', { className: 'dtm-card-head' },
                  h('span', { className: 'dtm-avatar', 'aria-hidden': true }, h(RobotIcon, { size: 22 })),
                  h('div', { className: 'dtm-card-main' },
                    h('div', { className: 'dtm-title' },
                      h('span', null, robot.name || robot.id),
                      h('span', { className: 'dtm-badge' },
                        h('span', { className: `dtm-dot dtm-dot-${status.kind}` }),
                        statusLabel,
                      ),
                      robot.hasSecret ? null : h('span', { className: 'dtm-badge', style: { color: 'var(--dsw-alias-state-warn-primary)' } }, '未设置密钥'),
                    ),
                    h('div', { className: 'dtm-appkey' }, robot.appKey),
                  ),
                  h('div', { className: 'dtm-actions' },
                    h('button', { type: 'button', className: 'dtm-btn dtm-btn-sm', onClick: () => openEdit(robot) }, '编辑'),
                    h('button', { type: 'button', className: 'dtm-btn dtm-btn-sm dtm-btn-danger', onClick: () => remove(robot) }, '删除'),
                  ),
                ),
                h('dl', { className: 'dtm-meta' },
                  h('dt', null, '工作区'),
                  h('dd', { className: 'dtm-mono' }, robot.workspace || '由已有会话决定'),
                  h('dt', null, '会话'),
                  h('dd', { className: 'dtm-mono' }, sessionId),
                  h('dt', null, '人设'),
                  h('dd', { className: robot.persona ? 'dtm-persona' : 'dtm-hint' },
                    robot.persona || '未设置，使用会话默认提示词'),
                  h('dt', null, '附件限额'),
                  h('dd', { className: 'dtm-hint' },
                    `单个 ${Math.round((robot.maxMediaBytes || 20 * 1024 * 1024) / 1024 / 1024)} MB · 单条 ${robot.maxMediaItems || 10} 个`),
                  status.error ? h('dt', null, '状态详情') : null,
                  status.error ? h('dd', { style: { color: 'var(--dsw-alias-state-error-primary)' } }, status.error) : null,
                ),
              )
            }),
          )

      return h('section', { className: 'dtm-page', 'aria-label': '钉钉机器人' },
        h('style', null, CSS),
        h('div', { className: 'dtm-scroll' },
          h('div', { className: 'dtm-content' },
            h('div', { className: 'dtm-head' },
              h('div', null,
                h('h1', null, '钉钉机器人'),
                h('p', { className: 'dtm-sub' }, '一个机器人一个工作区、会话和人设；消息通过钉钉 Stream 模式接入。'),
              ),
              h('button', { type: 'button', className: 'dtm-btn dtm-btn-primary', onClick: openAdd }, '＋ 添加机器人'),
            ),
            notice ? h('div', { className: 'dtm-notice', role: 'status' }, notice) : null,
            loadError ? h('div', { className: 'dtm-error', role: 'alert' }, `刷新状态失败：${loadError}`) : null,
            data?.adminError ? h('div', { className: 'dtm-error', role: 'alert' }, `保存配置失败：${data.adminError}`) : null,
            formView,
            listView,
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'dingtalk-multi',
        }, Page))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'dingtalk-multi',
          order: 21,
          label: () => '钉钉机器人',
        }, Icon))
      },
    }
  },
})
