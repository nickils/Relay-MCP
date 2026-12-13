/**
 * Relay MCP — browser half.
 *
 * A Relay profile's chat is driven from the other end: the remote agent acts
 * through this Harness, so a draft typed here would be addressed to nobody. The
 * composer therefore gives way to a card that says so, using the conversation's
 * own composer-takeover chain (the documented way a package the composer cannot
 * import replaces it for one Session).
 *
 * Written as a module-loader bundle by hand: no build step, no dependencies.
 * `require` resolves shared baseline modules, so React comes from the page.
 */
window.__ModuleLoader__.load({
  id: 'relay-mcp',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement

    /** Session ids this plugin owns; `sessionIdFor` in relay-harness.mjs sets the same prefix. */
    const SESSION_PREFIX = 'relay-'

    const card = {
      display: 'flex',
      flexDirection: 'column',
      gap: '4px',
      padding: '14px 16px',
      border: '1px dashed currentColor',
      borderRadius: '12px',
      opacity: 0.72,
      fontSize: '13px',
      lineHeight: '1.5',
    }

    const title = { fontWeight: 600, fontSize: '13px' }
    const body = { opacity: 0.85 }

    /**
     * The composer position for a Relay Session.
     * @param {{ matched: { sessionId: string } }} props - chain match from `select`.
     */
    function RelayComposer(props) {
      return h(
        'div',
        { style: card, role: 'note', 'data-relay-composer': props.matched.sessionId },
        h('div', { style: title }, 'Driven by a remote agent'),
        h(
          'div',
          { style: body },
          'This chat belongs to a Relay profile. Tool calls the remote agent makes appear here as they run. '
            + 'Typing here would reach nobody, so the composer is closed.',
        ),
      )
    }

    /**
     * Elect this composer for Relay Sessions only; every other chat keeps its own.
     * A selector must stay a pure function of the owner it receives.
     * @param {{ sessionId?: string }} owner - current Session identity.
     * @returns {{ sessionId: string } | null} the match, or null to leave the composer alone.
     */
    function select(owner) {
      const sessionId = typeof owner?.sessionId === 'string' ? owner.sessionId : undefined
      if (sessionId === undefined || !sessionId.startsWith(SESSION_PREFIX)) return null
      return { sessionId }
    }

    exports.name = 'relay-mcp-client'
    exports.inject = ['slots']

    /** @param {import('@deepseek-ai/cordis').Context} ctx - browser context. */
    exports.apply = function apply(ctx) {
      // Owned by the plugin fiber, so a reload removes the takeover with it.
      ctx.effect(() => ctx.slots.register({ name: 'conversation.composer', select }, RelayComposer))
    }

    return module.exports
  },
})
