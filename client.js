/**
 * Relay MCP — browser half.
 *
 * A Relay profile's chat is driven from the other end: the remote agent acts
 * through this Harness, so a draft typed here would be addressed to nobody. This
 * raises the conversation's own composer block for every Relay Session, which
 * makes the editor inert and shows the reason in it.
 *
 * It deliberately does NOT replace the composer: the access selector, model
 * seat and context meter that live in that bar belong to the app and keep
 * working, and a Relay chat still needs its access control.
 *
 * Written as a module-loader bundle by hand: no build step, no dependencies.
 */
window.__ModuleLoader__.load({
  id: 'relay-mcp',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    /** Session ids this plugin owns; `sessionIdFor` in relay-harness.mjs sets the same prefix. */
    const SESSION_PREFIX = 'relay-'

    /**
     * Shown inside the inert composer. It is a placeholder, so it must fit on
     * one line without truncation — the chat title and the recorded turns carry
     * the rest of the story.
     */
    const REASON = 'Driven by a remote agent — typing reaches nobody.'

    exports.name = 'relay-mcp-client'
    exports.inject = ['sessions', 'conversation']

    /** @param {import('@deepseek-ai/cordis').Context} ctx - browser context. */
    exports.apply = function apply(ctx) {
      let blocks
      try {
        blocks = ctx.conversation.blocks
      } catch (error) {
        console.error('[relay-mcp] no composer block registry; the Relay composer stays editable', error)
        return
      }
      /** Sessions this plugin has already blocked, so the list can be re-read freely. */
      const blocked = new Set()

      const sync = () => {
        const state = ctx.sessions?.list?.getSnapshot?.()
        const ids = state?.ids ?? []
        const present = new Set()
        for (const id of ids) {
          if (typeof id !== 'string' || !id.startsWith(SESSION_PREFIX)) continue
          present.add(id)
          if (blocked.has(id)) continue
          blocked.add(id)
          try {
            blocks.set(id, { reason: REASON })
          } catch (error) {
            blocked.delete(id)
            console.error('[relay-mcp] cannot block the composer', error)
          }
        }
        // A profile that went away leaves nothing behind.
        for (const id of [...blocked]) {
          if (present.has(id)) continue
          blocked.delete(id)
          try { blocks.set(id, undefined) } catch { /* already released */ }
          try { blocks.forget?.(id) } catch { /* already released */ }
        }
      }

      ctx.effect(() => {
        const stop = ctx.sessions.list.subscribe(sync)
        sync()
        return () => { stop?.() }
      })
    }

    return module.exports
  },
})
