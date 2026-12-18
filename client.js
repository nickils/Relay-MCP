/**
 * Relay MCP — browser half.
 *
 * Two independent jobs, each mounted only if its slot exists, so a Host that
 * provides one and not the other still gets what it can:
 *
 *   1. A Relay profile's chat is driven from the other end, so a draft typed
 *      there would be addressed to nobody. Every Relay Session gets the
 *      conversation's own composer block, which makes the editor inert and says
 *      why. It deliberately does NOT replace the composer: the access selector,
 *      model seat and context meter live in that bar, and a Relay chat still
 *      needs its access control.
 *
 *   2. Settings → Relay MCP, the one place profiles are created, renamed and
 *      removed. Saving is the Host's job (it owns the config editor); this page
 *      only asks `/relay/api/<method>` and renders the answer.
 *
 * Written as a module-loader bundle by hand: no build step, no dependencies.
 * Controls are our own markup styled with the app's theme tokens — Harness
 * Client packages must not be required as modules.
 */
window.__ModuleLoader__.load({
  // The loader matches this id against the package name it fetched the bundle
  // for (`plugins/??<package>/client.js`), so it must be the package name.
  id: 'dsh-relay-mcp',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement

    /** Session ids this plugin owns; `sessionIdFor` in relay-harness.mjs sets the same prefix. */
    const SESSION_PREFIX = 'relay-'
    /** Where the Host mounts the settings API. */
    const API_PREFIX = '/relay/api'
    /** Locale namespace for every string this page shows. */
    const NAMESPACE = 'relay-mcp'
    /** Position of our settings page among the shipped ones (General 0, Models 10, Plugins 60). */
    const SETTINGS_ORDER = 40

    const EN = {
      sectionTitle: 'Relay MCP',
      lead: 'A Relay profile is a chat in a workspace you choose, driven by an agent on the other end of an MCP endpoint. The Harness runs the tools, so your approvals, sandbox and workspace still apply.',
      toolsHeading: 'Tools',
      mcpToolsLabel: 'MCP server tools',
      mcpToolsHint: 'Tools answered by other MCP servers on this machine. They run outside the sandbox, so a remote agent gets that program’s own access.',
      on: 'On',
      off: 'Off',
      profilesHeading: 'Profiles',
      noProfiles: 'No profiles yet. Create one below.',
      newHeading: 'New profile',
      name: 'Name',
      nameHint: 'What the chat is called in its workspace.',
      workspace: 'Workspace',
      workspaceHint: 'Choose a workspace',
      noWorkspace: 'There is no workspace to put a profile in yet. Create one in the sidebar first — a Relay profile is a chat inside a workspace, and it cannot invent one.',
      access: 'Access',
      accessDefault: 'This Harness default',
      create: 'Create profile',
      rename: 'Rename',
      showToken: 'Show token',
      hideToken: 'Hide token',
      copy: 'Copy',
      copied: 'Copied.',
      remove: 'Remove',
      confirmRemove: 'Remove this profile and archive its chat?',
      cancel: 'Cancel',
      save: 'Save',
      notWritable: 'This Harness does not expose the config editor, so profiles cannot be changed here. Edit the plugin’s row in cordis.patch.yml instead.',
      created: 'Profile created. It starts serving as soon as its chat exists.',
      saved: 'Profile saved.',
      removed: 'Profile removed. Its chat was archived.',
      rotated: 'New token minted. The old one stops working immediately.',
      serving: 'Serving',
      notServing: 'Not serving',
      notPublishedHint: 'Reachable only on this machine. Set publicUrl in this plugin’s config to publish an address a remote agent can use.',
      tokenWarning: 'Anyone holding this token can use this profile’s tools on this machine.',
      rotate: 'New token',
      // Shown inside the inert composer. A placeholder, so it fits on one line —
      // the chat title and the recorded turns carry the rest of the story.
      composerReason: 'Driven by a remote agent — typing reaches nobody.',
    }

    const ZH = {
      sectionTitle: '中继 MCP',
      lead: '一个中继配置就是工作区里的一个会话，由另一端通过 MCP 端点驱动的代理操作。工具由 Harness 执行，因此审批、沙箱和工作区限制依然生效。',
      toolsHeading: '工具',
      mcpToolsLabel: 'MCP 服务器工具',
      mcpToolsHint: '由本机其他 MCP 服务器应答的工具。它们运行在沙箱之外，远程代理因此获得该程序自身的权限。',
      on: '开',
      off: '关',
      profilesHeading: '配置',
      noProfiles: '还没有配置。在下方新建一个。',
      newHeading: '新建配置',
      name: '名称',
      nameHint: '会话在工作区中显示的名字。',
      workspace: '工作区',
      workspaceHint: '选择工作区',
      noWorkspace: '还没有可放置配置的工作区。请先在侧边栏创建，中继配置本身不会创建工作区。',
      access: '权限',
      accessDefault: '使用此 Harness 的默认值',
      create: '创建配置',
      rename: '重命名',
      showToken: '显示令牌',
      hideToken: '隐藏令牌',
      copy: '复制',
      copied: '已复制。',
      remove: '删除',
      confirmRemove: '删除此配置并归档它的会话？',
      cancel: '取消',
      save: '保存',
      notWritable: '此 Harness 未提供配置编辑器，无法在这里修改配置。请直接编辑 cordis.patch.yml 中该插件的一行。',
      created: '配置已创建。会话建立后即刻开始服务。',
      saved: '配置已保存。',
      removed: '配置已删除，其会话已归档。',
      rotated: '已生成新令牌，旧令牌立即失效。',
      serving: '服务中',
      notServing: '未服务',
      notPublishedHint: '仅能在本机访问。在此插件配置中设置 publicUrl 以发布远程代理可用的地址。',
      tokenWarning: '任何持有此令牌的人都可以在本机使用此配置的工具。',
      rotate: '新令牌',
      composerReason: '由远程代理驱动 — 在此输入无人接收。',
    }

    const DE = {
      sectionTitle: 'Relay MCP',
      lead: 'Ein Relay-Profil ist ein Chat in einem Arbeitsbereich deiner Wahl, gesteuert von einem Agenten am anderen Ende eines MCP-Endpunkts. Die Werkzeuge führt das Harness aus, daher gelten weiterhin deine Freigaben, die Sandbox und der Arbeitsbereich.',
      toolsHeading: 'Werkzeuge',
      mcpToolsLabel: 'MCP-Server-Werkzeuge',
      mcpToolsHint: 'Werkzeuge, die andere MCP-Server auf diesem Rechner beantworten. Sie laufen außerhalb der Sandbox — ein entfernter Agent erhält den Zugriff des jeweiligen Programms.',
      on: 'Ein',
      off: 'Aus',
      profilesHeading: 'Profile',
      noProfiles: 'Noch keine Profile. Unten eines anlegen.',
      newHeading: 'Neues Profil',
      name: 'Name',
      nameHint: 'Wie der Chat in seinem Arbeitsbereich heißt.',
      workspace: 'Arbeitsbereich',
      workspaceHint: 'Arbeitsbereich wählen',
      noWorkspace: 'Es gibt noch keinen Arbeitsbereich für ein Profil. Lege zuerst einen in der Seitenleiste an — ein Relay-Profil ist ein Chat in einem Arbeitsbereich und kann keinen erfinden.',
      access: 'Zugriff',
      accessDefault: 'Standard dieses Harness',
      create: 'Profil anlegen',
      rename: 'Umbenennen',
      showToken: 'Token anzeigen',
      hideToken: 'Token verbergen',
      copy: 'Kopieren',
      copied: 'Kopiert.',
      remove: 'Entfernen',
      confirmRemove: 'Dieses Profil entfernen und seinen Chat archivieren?',
      cancel: 'Abbrechen',
      save: 'Speichern',
      notWritable: 'Dieses Harness stellt den Konfigurationseditor nicht bereit, daher lassen sich Profile hier nicht ändern. Bearbeite stattdessen die Zeile des Plugins in cordis.patch.yml.',
      created: 'Profil angelegt. Es bedient, sobald sein Chat existiert.',
      saved: 'Profil gespeichert.',
      removed: 'Profil entfernt. Sein Chat wurde archiviert.',
      rotated: 'Neues Token erzeugt. Das alte funktioniert sofort nicht mehr.',
      serving: 'Bedient',
      notServing: 'Nicht bedient',
      notPublishedHint: 'Nur auf diesem Rechner erreichbar. Setze publicUrl in der Konfiguration dieses Plugins, um eine Adresse für entfernte Agenten zu veröffentlichen.',
      tokenWarning: 'Wer dieses Token hat, kann die Werkzeuge dieses Profils auf diesem Rechner nutzen.',
      rotate: 'Neues Token',
      composerReason: 'Von einem entfernten Agenten gesteuert — Eingaben erreichen niemanden.',
    }

    const ES = {
      sectionTitle: 'Relay MCP',
      lead: 'Un perfil de Relay es un chat en un espacio de trabajo que elijas, controlado por un agente al otro lado de un endpoint MCP. Las herramientas las ejecuta Harness, así que tus aprobaciones, la caja de arena y el espacio de trabajo siguen aplicándose.',
      toolsHeading: 'Herramientas',
      mcpToolsLabel: 'Herramientas de servidores MCP',
      mcpToolsHint: 'Herramientas que responden otros servidores MCP de esta máquina. Se ejecutan fuera de la caja de arena, así que un agente remoto obtiene el acceso de ese programa.',
      on: 'Activado',
      off: 'Desactivado',
      profilesHeading: 'Perfiles',
      noProfiles: 'Aún no hay perfiles. Crea uno abajo.',
      newHeading: 'Nuevo perfil',
      name: 'Nombre',
      nameHint: 'Cómo se llama el chat en su espacio de trabajo.',
      workspace: 'Espacio de trabajo',
      workspaceHint: 'Elige un espacio de trabajo',
      noWorkspace: 'Todavía no hay ningún espacio de trabajo donde poner un perfil. Crea uno en la barra lateral primero: un perfil de Relay es un chat dentro de un espacio de trabajo y no puede inventarlo.',
      access: 'Acceso',
      accessDefault: 'Valor predeterminado de este Harness',
      create: 'Crear perfil',
      rename: 'Renombrar',
      showToken: 'Mostrar token',
      hideToken: 'Ocultar token',
      copy: 'Copiar',
      copied: 'Copiado.',
      remove: 'Eliminar',
      confirmRemove: '¿Eliminar este perfil y archivar su chat?',
      cancel: 'Cancelar',
      save: 'Guardar',
      notWritable: 'Este Harness no expone el editor de configuración, así que los perfiles no pueden cambiarse aquí. Edita la fila del plugin en cordis.patch.yml.',
      created: 'Perfil creado. Empieza a servir en cuanto exista su chat.',
      saved: 'Perfil guardado.',
      removed: 'Perfil eliminado. Su chat se archivó.',
      rotated: 'Nuevo token generado. El anterior deja de funcionar de inmediato.',
      serving: 'Sirviendo',
      notServing: 'Sin servir',
      notPublishedHint: 'Solo accesible en esta máquina. Define publicUrl en la configuración del plugin para publicar una dirección que un agente remoto pueda usar.',
      tokenWarning: 'Quien tenga este token puede usar las herramientas de este perfil en esta máquina.',
      rotate: 'Nuevo token',
      composerReason: 'Controlado por un agente remoto: escribir no llega a nadie.',
    }

    const FR = {
      sectionTitle: 'Relay MCP',
      lead: 'Un profil Relay est une conversation dans un espace de travail que vous choisissez, pilotée par un agent à l’autre bout d’un point de terminaison MCP. Les outils sont exécutés par Harness : vos approbations, le bac à sable et l’espace de travail s’appliquent toujours.',
      toolsHeading: 'Outils',
      mcpToolsLabel: 'Outils des serveurs MCP',
      mcpToolsHint: 'Outils fournis par les autres serveurs MCP de cette machine. Ils s’exécutent hors du bac à sable : un agent distant obtient donc l’accès de ce programme.',
      on: 'Activé',
      off: 'Désactivé',
      profilesHeading: 'Profils',
      noProfiles: 'Aucun profil pour l’instant. Créez-en un ci-dessous.',
      newHeading: 'Nouveau profil',
      name: 'Nom',
      nameHint: 'Le nom de la conversation dans son espace de travail.',
      workspace: 'Espace de travail',
      workspaceHint: 'Choisir un espace de travail',
      noWorkspace: 'Aucun espace de travail n’existe encore pour y placer un profil. Créez-en un dans la barre latérale : un profil Relay est une conversation dans un espace de travail, il ne peut pas en inventer un.',
      access: 'Accès',
      accessDefault: 'Valeur par défaut de ce Harness',
      create: 'Créer le profil',
      rename: 'Renommer',
      showToken: 'Afficher le jeton',
      hideToken: 'Masquer le jeton',
      copy: 'Copier',
      copied: 'Copié.',
      remove: 'Supprimer',
      confirmRemove: 'Supprimer ce profil et archiver sa conversation ?',
      cancel: 'Annuler',
      save: 'Enregistrer',
      notWritable: 'Ce Harness n’expose pas l’éditeur de configuration : les profils ne peuvent pas être modifiés ici. Modifiez plutôt la ligne du plugin dans cordis.patch.yml.',
      created: 'Profil créé. Il sert dès que sa conversation existe.',
      saved: 'Profil enregistré.',
      removed: 'Profil supprimé. Sa conversation a été archivée.',
      rotated: 'Nouveau jeton généré. L’ancien cesse de fonctionner immédiatement.',
      serving: 'En service',
      notServing: 'Hors service',
      notPublishedHint: 'Accessible uniquement sur cette machine. Définissez publicUrl dans la configuration du plugin pour publier une adresse utilisable par un agent distant.',
      tokenWarning: 'Toute personne qui détient ce jeton peut utiliser les outils de ce profil sur cette machine.',
      rotate: 'Nouveau jeton',
      composerReason: 'Piloté par un agent distant — taper ne parvient à personne.',
    }

    const JA = {
      sectionTitle: 'Relay MCP',
      lead: 'Relay プロファイルは、選んだワークスペース内のチャットで、MCP エンドポイントの向こう側にいるエージェントが操作します。ツールを実行するのは Harness なので、承認・サンドボックス・ワークスペースの制限はそのまま適用されます。',
      toolsHeading: 'ツール',
      mcpToolsLabel: 'MCP サーバーのツール',
      mcpToolsHint: 'このマシン上の他の MCP サーバーが応答するツールです。サンドボックスの外で動くため、リモートのエージェントはそのプログラム自身の権限を得ます。',
      on: 'オン',
      off: 'オフ',
      profilesHeading: 'プロファイル',
      noProfiles: 'まだプロファイルがありません。下で作成してください。',
      newHeading: '新しいプロファイル',
      name: '名前',
      nameHint: 'ワークスペース内でのチャット名です。',
      workspace: 'ワークスペース',
      workspaceHint: 'ワークスペースを選択',
      noWorkspace: 'プロファイルを置けるワークスペースがまだありません。先にサイドバーで作成してください。Relay プロファイルはワークスペース内のチャットであり、ワークスペース自体は作りません。',
      access: 'アクセス権',
      accessDefault: 'この Harness の既定値',
      create: 'プロファイルを作成',
      rename: '名前を変更',
      showToken: 'トークンを表示',
      hideToken: 'トークンを隠す',
      copy: 'コピー',
      copied: 'コピーしました。',
      remove: '削除',
      confirmRemove: 'このプロファイルを削除し、チャットをアーカイブしますか？',
      cancel: 'キャンセル',
      save: '保存',
      notWritable: 'この Harness は設定エディターを公開していないため、ここでプロファイルは変更できません。cordis.patch.yml の該当行を直接編集してください。',
      created: 'プロファイルを作成しました。チャットができ次第、配信を開始します。',
      saved: 'プロファイルを保存しました。',
      removed: 'プロファイルを削除しました。チャットはアーカイブ済みです。',
      rotated: '新しいトークンを発行しました。古いトークンは直ちに無効になります。',
      serving: '配信中',
      notServing: '停止中',
      notPublishedHint: 'このマシンからのみ到達できます。リモートのエージェントが使えるアドレスを公開するには、プラグイン設定で publicUrl を指定してください。',
      tokenWarning: 'このトークンを持つ人は、このマシン上でこのプロファイルのツールを使えます。',
      rotate: '新しいトークン',
      composerReason: 'リモートのエージェントが操作中 — 入力しても誰にも届きません。',
    }

    const PT = {
      sectionTitle: 'Relay MCP',
      lead: 'Um perfil Relay é uma conversa em um workspace que você escolhe, conduzida por um agente do outro lado de um endpoint MCP. As ferramentas são executadas pelo Harness, então suas aprovações, o sandbox e o workspace continuam valendo.',
      toolsHeading: 'Ferramentas',
      mcpToolsLabel: 'Ferramentas de servidores MCP',
      mcpToolsHint: 'Ferramentas respondidas por outros servidores MCP desta máquina. Elas rodam fora do sandbox, então um agente remoto recebe o acesso do próprio programa.',
      on: 'Ativado',
      off: 'Desativado',
      profilesHeading: 'Perfis',
      noProfiles: 'Ainda não há perfis. Crie um abaixo.',
      newHeading: 'Novo perfil',
      name: 'Nome',
      nameHint: 'Como a conversa aparece no workspace.',
      workspace: 'Workspace',
      workspaceHint: 'Escolha um workspace',
      noWorkspace: 'Ainda não há workspace para colocar um perfil. Crie um na barra lateral primeiro — um perfil Relay é uma conversa dentro de um workspace e não pode criar um.',
      access: 'Acesso',
      accessDefault: 'Padrão deste Harness',
      create: 'Criar perfil',
      rename: 'Renomear',
      showToken: 'Mostrar token',
      hideToken: 'Ocultar token',
      copy: 'Copiar',
      copied: 'Copiado.',
      remove: 'Remover',
      confirmRemove: 'Remover este perfil e arquivar sua conversa?',
      cancel: 'Cancelar',
      save: 'Salvar',
      notWritable: 'Este Harness não expõe o editor de configuração, então perfis não podem ser alterados aqui. Edite a linha do plugin em cordis.patch.yml.',
      created: 'Perfil criado. Ele começa a servir assim que a conversa existir.',
      saved: 'Perfil salvo.',
      removed: 'Perfil removido. A conversa foi arquivada.',
      rotated: 'Novo token gerado. O antigo para de funcionar imediatamente.',
      serving: 'Servindo',
      notServing: 'Sem servir',
      notPublishedHint: 'Acessível apenas nesta máquina. Defina publicUrl na configuração do plugin para publicar um endereço que um agente remoto possa usar.',
      tokenWarning: 'Quem tiver este token pode usar as ferramentas deste perfil nesta máquina.',
      rotate: 'Novo token',
      composerReason: 'Conduzido por um agente remoto — digitar não chega a ninguém.',
    }

    const RU = {
      sectionTitle: 'Relay MCP',
      lead: 'Профиль Relay — это чат в выбранном рабочем пространстве, которым управляет агент на другом конце конечной точки MCP. Инструменты выполняет Harness, поэтому ваши подтверждения, песочница и рабочее пространство по-прежнему действуют.',
      toolsHeading: 'Инструменты',
      mcpToolsLabel: 'Инструменты MCP-серверов',
      mcpToolsHint: 'Инструменты, на которые отвечают другие MCP-серверы на этой машине. Они работают вне песочницы, поэтому удалённый агент получает доступ самой программы.',
      on: 'Вкл.',
      off: 'Выкл.',
      profilesHeading: 'Профили',
      noProfiles: 'Профилей пока нет. Создайте ниже.',
      newHeading: 'Новый профиль',
      name: 'Имя',
      nameHint: 'Как чат называется в своём рабочем пространстве.',
      workspace: 'Рабочее пространство',
      workspaceHint: 'Выберите рабочее пространство',
      noWorkspace: 'Рабочего пространства для профиля ещё нет. Сначала создайте его на боковой панели — профиль Relay это чат внутри рабочего пространства, он не может его создать.',
      access: 'Доступ',
      accessDefault: 'По умолчанию в этом Harness',
      create: 'Создать профиль',
      rename: 'Переименовать',
      showToken: 'Показать токен',
      hideToken: 'Скрыть токен',
      copy: 'Копировать',
      copied: 'Скопировано.',
      remove: 'Удалить',
      confirmRemove: 'Удалить этот профиль и архивировать его чат?',
      cancel: 'Отмена',
      save: 'Сохранить',
      notWritable: 'Этот Harness не предоставляет редактор конфигурации, поэтому профили здесь изменить нельзя. Отредактируйте строку плагина в cordis.patch.yml.',
      created: 'Профиль создан. Он начнёт обслуживать запросы, как только появится его чат.',
      saved: 'Профиль сохранён.',
      removed: 'Профиль удалён. Его чат архивирован.',
      rotated: 'Выпущен новый токен. Старый перестаёт работать сразу.',
      serving: 'Обслуживает',
      notServing: 'Не обслуживает',
      notPublishedHint: 'Доступно только на этой машине. Укажите publicUrl в конфигурации плагина, чтобы опубликовать адрес для удалённого агента.',
      tokenWarning: 'Любой, у кого есть этот токен, может использовать инструменты этого профиля на этой машине.',
      rotate: 'Новый токен',
      composerReason: 'Управляется удалённым агентом — ввод никуда не доходит.',
    }

    /**
     * Every dictionary the client registers. `en` and `zh` are the two baselines
     * the locale service requires; the rest are the languages this Harness
     * ships, so a user who switched the app gets this page in their language
     * instead of a silent fallback to English.
     */
    const LOCALES = { en: EN, zh: ZH, de: DE, es: ES, fr: FR, ja: JA, pt: PT, ru: RU }

    /** Styles are rendered as part of the tree, so unmounting takes them with it. */
    const CSS = `
/* Page frame taken from the General page: 28px between groups, an 18px title, 13px group
   headings, one card per group and a hairline divider between its rows. */
.relay-page { display:flex; flex-direction:column; gap:28px; width:100%; min-width:0; padding:8px 0; color:var(--dsw-alias-label-primary); font-size:14px; line-height:22px; }
/* Title and lead are one block whose foot collapses 4px — the General page's own trick for
   keeping 24px between the title and the first group. */
.relay-head { display:flex; flex-direction:column; gap:8px; margin-bottom:-4px; }
.relay-title { margin:0; font-size:18px; line-height:28px; font-weight:500; }
.relay-lead { margin:0; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:20px; max-width:66ch; }
.relay-group { display:flex; flex-direction:column; gap:10px; min-width:0; }
.relay-group-title { margin:0; font-size:13px; line-height:22px; font-weight:500; color:var(--dsw-alias-label-primary); }
.relay-card { min-width:0; padding:0 16px; border:0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l1)); border-radius:var(--dsw-radius-xl, 12px); background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); }
.relay-row { display:flex; gap:24px; align-items:center; justify-content:space-between; padding:16px 0; border-bottom:0.5px solid var(--dsw-alias-border-l2); overflow-wrap:anywhere; }
.relay-row:last-child { border-bottom:none; }
.relay-row-stacked { flex-direction:column; align-items:stretch; gap:10px; }
.relay-label { display:flex; flex-direction:column; gap:2px; min-width:0; flex:1 1 auto; }
.relay-hint { color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
.relay-name { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-weight:500; }
.relay-dot { width:8px; height:8px; border-radius:50%; background:var(--dsw-alias-state-idle-primary); flex:none; }
.relay-dot[data-state='on'] { background:var(--dsw-alias-state-success-primary); }
.relay-dot[data-state='error'] { background:var(--dsw-alias-state-error-primary); }
.relay-chip { display:inline-flex; align-items:center; height:20px; padding:0 8px; font-size:11px; line-height:1; border-radius:999px; border:0.5px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); font-weight:400; box-sizing:border-box; }
.relay-mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); word-break:break-all; }
.relay-error { color:var(--dsw-alias-state-error-primary); font-size:13px; line-height:20px; margin:0; }
.relay-notice { color:var(--dsw-alias-state-success-primary); font-size:13px; line-height:20px; margin:0; }
.relay-warn { color:var(--dsw-alias-state-warn-primary); font-size:13px; line-height:20px; margin:0; max-width:66ch; }
/* Pushed to the trailing edge on its own, so a row with only a button still puts
   that button where every other row's actions are. */
.relay-actions { display:flex; gap:8px; flex-wrap:wrap; align-items:center; flex:none; margin-left:auto; }
/* Every control is 36px: the height the rest of the settings window uses, so a Relay row
   lines up with the rows above and below it rather than sitting a few pixels short. */
.relay-button { display:inline-flex; align-items:center; justify-content:center; height:36px; padding:0 14px; font:inherit; font-size:13px; line-height:20px; border-radius:var(--dsw-radius-md, 8px); border:0.5px solid var(--dsw-alias-border-l2); background:transparent; color:var(--dsw-alias-label-primary); cursor:pointer; white-space:nowrap; box-sizing:border-box; }
.relay-button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
.relay-button:disabled { opacity:.45; cursor:default; }
.relay-button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.relay-button[data-variant='primary'] { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); }
.relay-button[data-variant='primary']:hover:not(:disabled) { filter:brightness(1.06); background:var(--dsw-alias-brand-primary); }
.relay-button[data-variant='danger'] { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent); }
/* One installation-wide switch. The track is the brand colour when on, so the
   state reads at a glance without relying on the label beside it. */
.relay-switch { display:inline-flex; align-items:center; gap:10px; height:36px; padding:0 14px 0 4px; font:inherit; font-size:13px; line-height:20px; border-radius:999px; border:0.5px solid var(--dsw-alias-border-l2); background:transparent; color:var(--dsw-alias-label-primary); cursor:pointer; white-space:nowrap; box-sizing:border-box; }
.relay-switch:disabled { opacity:.45; cursor:default; }
.relay-switch:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.relay-switch-track { position:relative; width:38px; height:22px; flex:none; border-radius:999px; background:var(--dsw-alias-border-l2); transition:background .15s ease; }
.relay-switch[aria-checked='true'] .relay-switch-track { background:var(--dsw-alias-brand-primary); }
.relay-switch-knob { position:absolute; top:2px; left:2px; width:18px; height:18px; border-radius:50%; background:var(--dsw-alias-bg-base); transition:transform .15s ease; }
.relay-switch[aria-checked='true'] .relay-switch-knob { transform:translateX(16px); }
.relay-input, .relay-select { height:36px; padding:0 10px; font:inherit; font-size:13px; line-height:20px; border-radius:var(--dsw-radius-md, 8px); border:0.5px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-module-platform); color:var(--dsw-alias-label-primary); min-width:0; box-sizing:border-box; }
.relay-input:focus, .relay-select:focus { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-1px; }
.relay-control { display:flex; gap:8px; align-items:center; flex:0 1 320px; min-width:0; }
.relay-control-wide { flex:1 1 100%; width:100%; }
.relay-control > .relay-input, .relay-control > .relay-select { flex:1 1 auto; min-width:0; width:100%; }
.relay-code { display:flex; align-items:center; flex:1 1 auto; min-width:0; min-height:36px; padding:6px 10px; border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-module-platform); font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:12px; line-height:18px; word-break:break-all; box-sizing:border-box; }
.relay-empty { margin:0; padding:16px 0; color:var(--dsw-alias-label-secondary); }
.relay-inline { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
@media (max-width:640px) {
  .relay-row { flex-direction:column; align-items:stretch; gap:10px; }
  .relay-control { flex:1 1 auto; }
}
`

    /** Slots, locale and the folder picker are optional: a Host without them still gets the composer block. */
    function service(ctx, name) {
      try {
        const found = typeof ctx.get === 'function' ? ctx.get(name) : undefined
        if (found !== undefined && found !== null) return found
      } catch {
        /* not registered under that name */
      }
      try {
        return ctx[name]
      } catch {
        return undefined
      }
    }

    const messageOf = (error) => (error instanceof Error ? error.message : String(error))

    /** One refusal from the settings API, with the code kept so a refusal can be told from a broken pipe. */
    class RelayApiError extends Error {
      constructor(code, message) {
        super(message)
        this.code = code
      }
    }

    /** One settings call, with the server's own refusal text kept intact. */
    async function callApi(method, payload) {
      let response
      try {
        response = await fetch(`${API_PREFIX}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload ?? {}),
        })
      } catch (error) {
        throw new RelayApiError('network', messageOf(error))
      }
      let body
      try {
        body = await response.json()
      } catch {
        // A save restarts the plugin row, and the route answering this request
        // can go away underneath it. That is a transport failure, not a refusal.
        throw new RelayApiError('network', `the settings API answered ${response.status} without a body`)
      }
      if (body?.ok === true) return body.value
      throw new RelayApiError(body?.error?.code ?? 'failed', body?.error?.message ?? `the settings API answered ${response.status}`)
    }

    /**
     * Session ids of the profiles the Host currently has, once its state has
     * been read. `null` means "not read yet", so the prefix rule applies until
     * then. A removed profile's chat is a chat with an inert composer only
     * while the profile exists: after Remove (which archives the chat) and an
     * unarchive it is an ordinary Harness chat, and its own prompt must work.
     */
    let knownProfileSessions = null
    const profileWatchers = new Set()
    function rememberProfileSessions(value) {
      const next = new Set()
      for (const profile of Array.isArray(value?.profiles) ? value.profiles : []) {
        if (typeof profile?.sessionId === 'string' && profile.sessionId !== '') next.add(profile.sessionId)
      }
      knownProfileSessions = next
      for (const watch of [...profileWatchers]) {
        try { watch() } catch { /* one watcher's failure must not stop the others */ }
      }
    }

    // ── Job 1: the composer of a Relay chat ────────────────────────────────

    function installComposerBlock(ctx, t, locale) {
      const blocks = service(ctx, 'conversation')?.blocks
      if (typeof blocks?.set !== 'function') {
        console.error('[relay-mcp] no composer block registry; the Relay composer stays editable')
        return
      }
      const sessions = service(ctx, 'sessions')
      /**
       * Session id → the reason string currently set on it. Keeping the text
       * (not just the id) is what lets a language switch update the placeholder:
       * the registry skips a write that would not change the block.
       */
      const blocked = new Map()

      const release = (id) => {
        blocked.delete(id)
        try { blocks.set(id, undefined) } catch { /* already released */ }
      }

      const sync = () => {
        const reason = t('composerReason')
        const state = sessions?.list?.getSnapshot?.()
        const ids = state?.ids ?? []
        const present = new Set()
        for (const id of ids) {
          if (typeof id !== 'string' || !id.startsWith(SESSION_PREFIX)) continue
          // A chat whose profile no longer exists is not a Relay chat any more.
          if (knownProfileSessions !== null && !knownProfileSessions.has(id)) continue
          present.add(id)
          if (blocked.get(id) === reason) continue
          try {
            blocks.set(id, { reason })
            blocked.set(id, reason)
          } catch (error) {
            blocked.delete(id)
            console.error('[relay-mcp] cannot block the composer', error)
          }
        }
        // A profile that went away leaves nothing behind.
        for (const id of [...blocked.keys()]) {
          if (present.has(id)) continue
          release(id)
        }
      }

      ctx.effect(() => {
        profileWatchers.add(sync)
        const stop = sessions?.list?.subscribe?.(sync)
        // The placeholder is text, so it has to follow the active language.
        const stopLocale = locale?.subscribe?.(sync)
        // Learn which relay-* sessions really are profiles. Until this answers
        // the prefix rule holds; afterwards a removed profile's chat is free.
        void callApi('state').then((value) => {
          if (profileWatchers.has(sync)) rememberProfileSessions(value)
        }).catch(() => {})
        sync()
        return () => {
          profileWatchers.delete(sync)
          stop?.()
          stopLocale?.()
          // The composer-block registry belongs to the conversation package and
          // outlives this plugin's fiber. Releasing only the subscriptions used
          // to leave every Relay chat's composer inert after the plugin unloaded.
          // Set the block to undefined; do not forget() the store here. A mounted
          // conversation holds the store it was injected with, so forgetting it
          // would detach that consumer and a re-applied plugin would write into
          // a new store the composer never reads.
          for (const id of [...blocked.keys()]) release(id)
        }
      }, 'relay-mcp: composer block')
    }

    // ── Job 2: Settings → Relay MCP ────────────────────────────────────────
    /** One profile: what it is, where it lives, and the three things you can do to it. */
    function ProfileCard(props) {
      const { profile, page } = props
      const { t, busy, editing, confirming, revealed } = page
      const isEditing = editing?.id === profile.id
      const isConfirming = confirming === profile.id
      const token = revealed?.id === profile.id ? revealed.token : null
      const status = profile.error !== null ? 'error' : profile.running ? 'on' : 'off'

      const rows = [
        h('div', { className: 'relay-row', key: 'main' },
          h('div', { className: 'relay-label' },
            h('span', { className: 'relay-name' },
              h('span', { className: 'relay-dot', 'data-state': status }),
              profile.name,
              h('span', { className: 'relay-chip' }, profile.access ?? t('accessDefault')),
              h('span', { className: 'relay-chip' }, profile.running ? t('serving') : t('notServing')),
            ),
            h('span', { className: 'relay-hint' }, profile.cwd),
            h('span', { className: 'relay-mono' }, page.endpointUrl ?? profile.url),
            profile.published ? null : h('span', { className: 'relay-hint' }, t('notPublishedHint')),
            profile.error === null ? null : h('span', { className: 'relay-error' }, profile.error),
          ),
          h('div', { className: 'relay-actions' },
            h('button', {
              type: 'button',
              className: 'relay-button',
              disabled: busy || !page.writable,
              onClick: () => page.setEditing({ id: profile.id, name: profile.name, access: profile.access ?? '' }),
            }, t('rename')),
            h('button', {
              type: 'button',
              className: 'relay-button',
              disabled: busy,
              onClick: () => (token === null ? page.reveal(profile) : page.setRevealed(null)),
            }, token === null ? t('showToken') : t('hideToken')),
            h('button', {
              type: 'button',
              className: 'relay-button',
              'data-variant': 'danger',
              disabled: busy || !page.writable,
              onClick: () => page.setConfirming(profile.id),
            }, t('remove')),
          ),
        ),
      ]

      if (isEditing) {
        rows.push(h('div', {
          className: 'relay-row',
          key: 'edit',
          // The Settings dialog closes on an unprevented Escape. The edit row
          // owns Escape wherever focus is inside it — the name input, the
          // access select, Save or Cancel — so Escape cancels only the edit.
          onKeyDown: (event) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            page.setEditing(null)
          },
        },
          h('div', { className: 'relay-control' },
            h('input', {
              className: 'relay-input',
              value: editing.name,
              autoFocus: true,
              disabled: busy,
              'aria-label': t('name'),
              onChange: (event) => page.setEditing({ id: profile.id, name: event.target.value, access: editing.access }),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  if (editing.name.trim() !== '') page.saveEdit(profile)
                }
              },
            }),
            h('select', {
              className: 'relay-select',
              value: editing.access,
              disabled: busy,
              'aria-label': t('access'),
              onChange: (event) => page.setEditing({ id: profile.id, name: editing.name, access: event.target.value }),
            },
                  page.presets.map((preset) => h('option', { key: preset.value, value: preset.value }, preset.label)),
                  // A hand-edited or retired preset is not in the catalog; keep
                  // it visible as the current choice instead of letting the
                  // select show something the profile does not actually use.
                  ...(editing.access !== '' && !page.presets.some((preset) => preset.value === editing.access)
                    ? [h('option', { key: '__current', value: editing.access }, editing.access)]
                    : []),
                  h('option', { key: '__default', value: '' }, t('accessDefault')),
                ),
          ),
          h('div', { className: 'relay-actions' },
            h('button', {
              type: 'button',
              className: 'relay-button',
              'data-variant': 'primary',
              disabled: busy || !page.writable || editing.name.trim() === '',
              onClick: () => page.saveEdit(profile),
            }, t('save')),
            h('button', { type: 'button', className: 'relay-button', disabled: busy, onClick: () => page.setEditing(null) }, t('cancel')),
          ),
        ))
      }

      if (token !== null) {
        rows.push(h('div', { className: 'relay-row relay-row-stacked', key: 'token' },
          h('div', { className: 'relay-control relay-control-wide' },
            h('code', { className: 'relay-code' }, token),
            h('button', {
              type: 'button',
              className: 'relay-button',
              onClick: () => page.copyToken(profile.id, token),
            }, page.copied === profile.id ? t('copied') : t('copy')),
            h('button', { type: 'button', className: 'relay-button', disabled: busy || !page.writable, onClick: () => page.rotate(profile) }, t('rotate')),
          ),
          h('span', { className: 'relay-warn' }, t('tokenWarning')),
        ))
      }

      if (isConfirming) {
        rows.push(h('div', { className: 'relay-row', key: 'confirm' },
          h('span', { className: 'relay-hint', role: 'alert' }, t('confirmRemove')),
          h('div', { className: 'relay-actions' },
            h('button', { type: 'button', className: 'relay-button', 'data-variant': 'danger', disabled: busy || !page.writable, autoFocus: true, onClick: () => page.remove(profile) }, t('remove')),
            h('button', { type: 'button', className: 'relay-button', disabled: busy, onClick: () => page.setConfirming(null) }, t('cancel')),
          ),
        ))
      }

      return rows
    }

    /** One labelled row of the new-profile form: a label on the left, a control on the right. */
    function FieldRow(props) {
      return h('div', { className: 'relay-row' },
        h('div', { className: 'relay-label' },
          h('span', null, props.label),
          props.hint === undefined ? null : h('span', { className: 'relay-hint' }, props.hint),
        ),
        h('div', { className: 'relay-control' }, props.children),
      )
    }

    /** The whole page: the profile list, and a form that adds one. */
    function RelaySettingsPage(props) {
      const t = props.t
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [draft, setDraft] = React.useState({ name: '', cwd: '', access: '' })
      const [editing, setEditing] = React.useState(null)
      const [confirming, setConfirming] = React.useState(null)
      const [revealed, setRevealed] = React.useState(null)
      const [copied, setCopied] = React.useState(null)
      const alive = React.useRef(true)
      const generation = React.useRef(0)
      const timers = React.useRef(new Map())
      const copiedTimer = React.useRef(null)

      /** Wait, but let unmount clear the timer and release the loop to exit. */
      const wait = React.useCallback((ms) => new Promise((resolve) => {
        const timer = setTimeout(() => {
          timers.current.delete(timer)
          resolve()
        }, ms)
        timers.current.set(timer, resolve)
      }), [])

      React.useEffect(() => () => {
        alive.current = false
        generation.current += 1
        for (const [timer, resolve] of timers.current) {
          clearTimeout(timer)
          resolve()
        }
        timers.current.clear()
        if (copiedTimer.current !== null) clearTimeout(copiedTimer.current)
      }, [])

      // Every string is resolved through `t` at render time, so following the
      // app's language is just a re-render: subscribe to the locale snapshot and
      // re-read it. Without a locale service this is the constant 0.
      const localeFace = props.locale
      React.useSyncExternalStore(
        React.useCallback((onChange) => {
          const stop = localeFace?.subscribe?.(onChange)
          return typeof stop === 'function' ? stop : () => {}
        }, [localeFace]),
        React.useCallback(() => localeFace?.getSnapshot?.()?.revision ?? 0, [localeFace]),
      )

      const load = React.useCallback(async () => {
        const generationAtStart = ++generation.current
        try {
          const value = await callApi('state')
          if (!alive.current || generationAtStart !== generation.current) return
          setState(value)
          rememberProfileSessions(value)
          setError(null)
          // Offer the first workspace and the first access level until the user
          // says otherwise; an empty list stays empty rather than inventing a path.
          setDraft((current) => ({
            name: current.name,
            cwd: current.cwd !== '' ? current.cwd : (value.workspaces[0]?.path ?? ''),
            // The Harness decides what a new profile runs under unless the user
            // picks something; a preset chosen here would silently override it.
            access: current.access,
          }))
        } catch (failure) {
          if (alive.current && generationAtStart === generation.current) setError(messageOf(failure))
        }
      }, [])

      React.useEffect(() => { void load() }, [load])

      /**
       * Re-read the page after the row restarted. A save tears this row down and
       * builds it again, so the new route may not answer on the first try; a few
       * short retries converge without showing a spinner that never stops.
       */
      const refreshSoon = React.useCallback(async () => {
        const generationAtStart = ++generation.current
        for (let attempt = 0; attempt < 6; attempt += 1) {
          await wait(300 * (attempt + 1))
          if (!alive.current || generationAtStart !== generation.current) return
          try {
            const value = await callApi('state')
            if (!alive.current || generationAtStart !== generation.current) return
            setState(value)
            rememberProfileSessions(value)
            setError(null)
            return
          } catch {
            /* the plugin row is still coming back up */
          }
        }
      }, [wait])

      const mutate = React.useCallback(async (method, payload, done, verify) => {
        generation.current += 1
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const value = await callApi(method, payload)
          if (!alive.current) return false
          if (value && Array.isArray(value.profiles)) {
            setState(value)
            rememberProfileSessions(value)
          }
          setNotice(done)
          void refreshSoon()
          return true
        } catch (failure) {
          if (!alive.current) return false
          if (failure?.code !== 'network') {
            setError(messageOf(failure))
            return false
          }
          // The transport died mid-answer. The write most likely landed, because
          // the only thing that tears the route down is the save itself, so read
          // the truth back instead of reporting a failure that may not exist.
          let confirmed = false
          try {
            const value = await callApi('state')
            if (!alive.current) return false
            setState(value)
            rememberProfileSessions(value)
            // A reset before the POST reached the Host looks the same as a lost
            // answer. Claim success only when the state shows the change landed.
            if (typeof verify === 'function' && !verify(value)) {
              setError(messageOf(failure))
              void refreshSoon()
              return false
            }
            setNotice(done)
            confirmed = true
          } catch {
            if (alive.current) setError(messageOf(failure))
          }
          void refreshSoon()
          return confirmed
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [refreshSoon])

      if (state === null) {
        return h('section', { className: 'relay-page' },
          h('style', null, CSS),
          h('div', { className: 'relay-head' },
            h('h2', { className: 'relay-title' }, t('sectionTitle')),
            error === null
              ? h('p', { className: 'relay-lead' }, '…')
              : h('p', { className: 'relay-error' }, error),
          ),
        )
      }

      const create = async (event) => {
        if (event !== undefined && typeof event.preventDefault === 'function') event.preventDefault()
        const before = new Set(state.profiles.map((profile) => profile.id))
        const ok = await mutate(
          'create',
          { name: draft.name, cwd: draft.cwd, access: draft.access },
          t('created'),
          (value) => value.profiles.some((profile) => !before.has(profile.id) && profile.name === draft.name.trim()),
        )
        if (ok) setDraft({ name: '', cwd: state.workspaces[0]?.path ?? '', access: '' })
      }

      /**
       * The installation-wide switch. No notice: the switch itself is the
       * feedback, and it only moves once the new value came back from the Host.
       */
      const toggleTools = async () => {
        const wanted = !state.mcpTools
        await mutate('tools', { mcpTools: wanted }, null, (value) => value.mcpTools === wanted)
      }

      const page = {
        t, busy, editing, confirming, revealed, copied, writable: state.writable,
        presets: state.presets,
        // The shared address: the bearer picks the profile, so every row shows
        // the same one. A profile's own path still works; it is just not the
        // address to hand out.
        endpointUrl: state.endpoint?.publicUrl ?? state.endpoint?.localUrl ?? null,
        setEditing, setConfirming, setRevealed,
        copyToken: async (id, token) => {
          // Only show “Copied.” after the write succeeded; the token is on
          // screen and selectable either way, so a refusal needs no panel.
          const clipboard = navigator.clipboard
          if (typeof clipboard?.writeText !== 'function') return
          try {
            await clipboard.writeText(token)
          } catch {
            return
          }
          if (!alive.current) return
          setCopied(id)
          if (copiedTimer.current !== null) clearTimeout(copiedTimer.current)
          copiedTimer.current = setTimeout(() => {
            copiedTimer.current = null
            if (alive.current) setCopied(null)
          }, 2000)
        },
        reveal: async (profile) => {
          setError(null)
          try {
            const value = await callApi('reveal', { id: profile.id })
            setRevealed({ id: profile.id, token: value.token })
          } catch (failure) {
            setError(messageOf(failure))
          }
        },
        rotate: async (profile) => {
          if (!state.writable) return
          setBusy(true)
          setError(null)
          try {
            const value = await callApi('rotate', { id: profile.id })
            setRevealed({ id: profile.id, token: value.token })
            setNotice(t('rotated'))
          } catch (failure) {
            setError(messageOf(failure))
          } finally {
            setBusy(false)
          }
        },
        saveEdit: async (profile) => {
          if (!state.writable || editing?.name.trim() === '') return
          const payload = { id: profile.id, name: editing.name }
          // Send access only when the edit changed it. A profile whose stored
          // access is a retired or hand-edited preset must still be renameable:
          // the server refuses a preset it does not offer, so re-sending the
          // old value as if it were a new choice made a name-only edit fail.
          const current = profile.access ?? ''
          const choice = editing.access ?? current
          // An empty select means "keep this Harness's default", which is an
          // explicit clear, not an absent field.
          if (choice !== current) payload.access = choice === '' ? null : choice
          const ok = await mutate('update', payload, t('saved'), (value) => value.profiles.some((candidate) => (
            candidate.id === payload.id
            && candidate.name === payload.name.trim()
            && (payload.access === undefined
              || (payload.access === null ? candidate.access === null : candidate.access === payload.access))
          )))
          if (ok) setEditing(null)
        },
        remove: async (profile) => {
          if (!state.writable) return
          const ok = await mutate('remove', { id: profile.id }, t('removed'),
            (value) => !value.profiles.some((candidate) => candidate.id === profile.id))
          if (ok) {
            setConfirming(null)
            setRevealed(null)
          }
        },
      }

      return h('section', { className: 'relay-page' },
        h('style', null, CSS),
        h('div', { className: 'relay-head' },
          h('h2', { className: 'relay-title' }, t('sectionTitle')),
          h('p', { className: 'relay-lead' }, t('lead')),
        ),

        error === null ? null : h('p', { className: 'relay-error', role: 'alert' }, error),
        notice === null ? null : h('p', { className: 'relay-notice', role: 'status' }, notice),

        h('section', { className: 'relay-group' },
          h('h3', { className: 'relay-group-title' }, t('toolsHeading')),
          h('div', { className: 'relay-card' },
            h(FieldRow, { label: t('mcpToolsLabel'), hint: t('mcpToolsHint') },
              h('button', {
                type: 'button',
                className: 'relay-switch',
                role: 'switch',
                'aria-checked': state.mcpTools === false ? 'false' : 'true',
                'aria-label': t('mcpToolsLabel'),
                disabled: busy || !state.writable,
                onClick: () => { void toggleTools() },
              },
                h('span', { className: 'relay-switch-track' }, h('span', { className: 'relay-switch-knob' })),
                h('span', null, state.mcpTools === false ? t('off') : t('on')),
              ),
            ),
          ),
        ),

        h('section', { className: 'relay-group' },
          h('h3', { className: 'relay-group-title' }, t('profilesHeading')),
          h('div', { className: 'relay-card' },
            state.profiles.length === 0
              ? h('p', { className: 'relay-empty' }, t('noProfiles'))
              : state.profiles.map((profile) => h(ProfileCard, { key: profile.id, profile, page })),
          ),
        ),

        h('section', { className: 'relay-group' },
          h('h3', { className: 'relay-group-title' }, t('newHeading')),
          h('div', { className: 'relay-card' },
            h('form', { onSubmit: create, style: { display: 'contents' } },
              h(FieldRow, { label: t('name'), hint: t('nameHint') },
                h('input', {
                  className: 'relay-input',
                  value: draft.name,
                  disabled: busy || !state.writable,
                  'aria-label': t('name'),
                  onChange: (event) => setDraft({ ...draft, name: event.target.value }),
                }),
              ),
              // Only workspaces that already exist: the profile becomes a chat in
              // one, and a directory picked here would be a workspace with no chat
              // list, no title and no identity of its own.
              h(FieldRow, {
                label: t('workspace'),
                hint: state.workspaces.length === 0 ? t('noWorkspace') : draft.cwd,
              },
                h('select', {
                  className: 'relay-select',
                  value: draft.cwd,
                  disabled: busy || !state.writable || state.workspaces.length === 0,
                  'aria-label': t('workspace'),
                  onChange: (event) => setDraft({ ...draft, cwd: event.target.value }),
                },
                  h('option', { value: '' }, t('workspaceHint')),
                  state.workspaces.map((workspace) => h('option', { key: workspace.id, value: workspace.path },
                    workspace.title === '' ? workspace.path : `${workspace.title} — ${workspace.path}`)),
                ),
              ),
              h(FieldRow, { label: t('access') },
                h('select', {
                  className: 'relay-select',
                  value: draft.access,
                  disabled: busy || !state.writable,
                  'aria-label': t('access'),
                  onChange: (event) => setDraft({ ...draft, access: event.target.value }),
                },
                  state.presets.map((preset) => h('option', { key: preset.value, value: preset.value }, preset.label)),
                  h('option', { value: '' }, t('accessDefault')),
                ),
              ),
              h('div', { className: 'relay-row' },
                // Render nothing at all when the Host can write: an empty span is
                // still a flex item, and the button would not sit flush right.
                state.writable ? null : h('span', { className: 'relay-hint' }, t('notWritable')),
                h('div', { className: 'relay-actions' },
                  h('button', {
                    type: 'submit',
                    className: 'relay-button',
                    'data-variant': 'primary',
                    disabled: busy || !state.writable || draft.name.trim() === '' || draft.cwd.trim() === '',
                  }, t('create')),
                ),
              ),
            ),
          ),
        ),
      )
    }

    /**
     * Mount Settings → Relay MCP, and the text it speaks.
     *
     * The section is registered through the slot that owns it: when that
     * declaration collapses the entry goes with it, and when it returns the
     * entry is installed again. Text goes through the Client locale service;
     * without it the English dictionary is still a complete page.
     */
    function installSettingsPage(ctx, t, locale) {
      const slots = service(ctx, 'slots')
      if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') return

      // Built once: the slot re-reads it on each projection, and these are plain
      // functions, so there is nothing to invalidate. The locale snapshot rides
      // along so the page can re-render when the language changes.
      const injected = { t, ...(typeof locale?.subscribe === 'function' ? { locale } : {}) }

      ctx.effect(() => slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: 'relay-mcp',
        order: SETTINGS_ORDER,
        // A thunk: the nav row re-reads it on a locale change.
        label: () => t('sectionTitle'),
        inject: () => injected,
      }, RelaySettingsPage)), 'relay-mcp: settings section')
    }

    exports.name = 'relay-mcp-client'
    /** The dictionaries above, exported so a test can prove they stay in step. */
    exports.locales = LOCALES
    /**
     * The two services both jobs are built on: `sessions` drives the composer
     * block, `conversation` owns the block registry, and `slots` is what a
     * settings page is. Declaring them keeps the proven property-access path.
     * `locale` stays optional and is read through `ctx.get`, so a Host that
     * lacks it loses a language, not the page.
     */
    exports.inject = ['sessions', 'conversation', 'slots']

    /**
     * The page's text, resolved through the Host's own locale service.
     *
     * `bind` reads the active language at call time, so this follows the app —
     * whatever the user (or their browser) chose in Settings → Language — with
     * the built-in English dictionary as the floor when no locale service is
     * composed at all.
     */
    function makeTranslator(locale) {
      let translate
      try {
        translate = typeof locale?.bind === 'function' ? locale.bind(NAMESPACE) : undefined
      } catch {
        translate = undefined
      }
      return (key) => {
        if (typeof translate === 'function') {
          try {
            const text = translate(key)
            if (typeof text === 'string' && text !== '' && text !== key) return text
          } catch { /* fall through to the built-in dictionary */ }
        }
        return EN[key] ?? key
      }
    }

    /** Register every dictionary this Harness ships, then hand a translator to the two jobs. */
    function installLocale(ctx) {
      const locale = service(ctx, 'locale')
      if (typeof locale?.register === 'function') {
        ctx.effect(() => locale.register(NAMESPACE, LOCALES), 'relay-mcp: locale')
      }
      return { locale, t: makeTranslator(locale) }
    }

    /** @param {import('@deepseek-ai/cordis').Context} ctx - browser context. */
    exports.apply = function apply(ctx) {
      const { locale, t } = installLocale(ctx)
      installComposerBlock(ctx, t, locale)
      installSettingsPage(ctx, t, locale)
    }

    return module.exports
  },
})
