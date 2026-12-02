/* Client half: a "Gemini 缓存" section in Settings. The proxy itself serves the
 * management page, so the section embeds it as an iframe (same-origin with the
 * proxy, no cross-origin fetch) and offers a standalone-window link. */
window.__ModuleLoader__.load({
  id: 'dsh-gemini-cache-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const UI = 'http://127.0.0.1:18787/__gemini-cache/ui'

    const styles = {
      wrap: { padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '10px', color: 'var(--dsw-alias-text-primary, inherit)' },
      head: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
      title: { fontSize: '16px', fontWeight: 600, margin: 0 },
      muted: { fontSize: '12px', color: 'var(--dsw-alias-text-tertiary, rgba(128,128,128,.9))' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      button: { padding: '5px 11px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))', background: 'var(--dsw-alias-fill-secondary, rgba(128,128,128,.08))', color: 'inherit', cursor: 'pointer', fontSize: '13px' },
      frame: { width: '100%', height: '72vh', minHeight: '420px', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.25))', borderRadius: '10px', background: 'transparent' },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-text-tertiary, rgba(128,128,128,.9))' },
    }

    function Panel() {
      const [nonce, setNonce] = React.useState(0)
      const open = () => {
        try {
          window.open(UI, '_blank', 'noopener')
        } catch {
          /* ignore */
        }
      }
      return h('div', { style: styles.wrap },
        h('div', { style: styles.head },
          h('h2', { style: styles.title }, 'Gemini 缓存代理'),
          h('span', { style: styles.muted }, '本地管理界面（由代理自己提供）'),
        ),
        h('div', { style: styles.row },
          h('button', { style: styles.button, onClick: () => setNonce((value) => value + 1) }, '刷新'),
          h('button', { style: styles.button, onClick: open }, '在新窗口打开'),
        ),
        h('iframe', {
          key: nonce,
          src: UI + '?v=' + nonce,
          title: 'Gemini 缓存管理',
          style: styles.frame,
          allow: 'clipboard-write',
        }),
        h('div', { style: styles.hint }, '如果这里显示空白：代理尚未启动。启动 DSH 窗口后点「刷新」；仍空白则在浏览器打开上面的「在新窗口打开」。'),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'gemini-cache', order: 55, label: () => 'Gemini 缓存' },
            Panel,
          ),
        )
      },
    }
  },
})
