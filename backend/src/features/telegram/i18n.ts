// The bot's own words, in English and Russian.
//
// Plain text only, with `{name}` placeholders: the same catalog feeds button
// labels, toasts and topic names (which are not HTML) and message bodies (which
// are). `t` fills placeholders verbatim; `tHtml` escapes the whole result for
// parse_mode HTML and takes already-safe markup (a link) through a separate
// argument, so nothing user-controlled (a project name, a session title, an
// error text) can ever reach Telegram as markup.
//
// `ru` is typed against `en`, so a key missing from one is a compile error.
// The placeholders have to match by hand; the tests check them.

import { escapeHtml } from './format'

export type Locale = 'en' | 'ru'

const en = {
  'help.text':
    'agentoo bot: drive your agentoo coding sessions from Telegram.\n\n' +
    'Every session is a topic in this chat. Write in a topic to talk to its session, and the answer comes back there.\n\n' +
    '/new [title] starts a session in one of your projects.\n' +
    '/sessions opens an existing session here as a topic.\n' +
    '/help shows this message.\n' +
    '/app opens agentoo itself.\n\n' +
    'Inside a topic: /auto, /code and /talk switch the mode (Auto runs each message as Code or Talk, whichever it asks for; Talk is read-only), /stop interrupts the running turn, /task picks Jira tasks to attach to the session. ' +
    'While the agent works, a status message shows its progress (plan, helper agents, recent steps) and has a Stop button; ' +
    'when the turn ends it becomes a short summary with the full step log folded away.',

  'btn.openApp': 'Open agentoo',
  'btn.openInApp': 'Open in app',
  'btn.openHere': 'Open here',
  'btn.openCompacted': 'Open compacted session here',
  'btn.stop': '⏹ Stop',
  'btn.chooseJira': '📎 Choose Jira tasks',
  'btn.jiraTasks': '📎 Jira tasks',
  'btn.cancel': 'Cancel',
  'btn.prev': '‹ Back',
  'btn.next': 'More ›',
  'menu.cancelled': 'Cancelled.',

  'toast.modeAuto': 'Mode: Auto',
  'toast.modeCode': 'Mode: Code',
  'toast.modeQa': 'Mode: Talk (read-only)',
  'toast.expired': 'This menu has expired. Send the command again.',
  'toast.failed': 'That did not work. Try again.',
  'toast.stopping': 'Stopping…',
  'toast.opening': 'Opening…',
  // An old "Send now" button, from before attachments went straight to the
  // session: there is nothing left for it to send.
  'toast.sendNowGone': 'Attachments go straight to the session now. Just send a message.',

  // The keys say what is stored ('qa'), the words say what the user is told:
  // Q&A was renamed Talk, and the stored and API value stayed 'qa'.
  'mode.name.auto': 'Auto',
  'mode.name.code': 'Code',
  'mode.name.qa': 'Talk',
  'mode.current':
    'Current mode: {mode}. Use /auto, /code or /talk to change it, or the buttons below.',
  'mode.auto':
    'Mode: Auto. Each message runs as Code or Talk depending on what it asks; when unsure, Talk.',
  'mode.code': 'Mode: Code. The agent works normally.',
  'mode.qa': 'Mode: Talk. The agent only replies; it will not change anything.',

  'stop.requested': 'Interrupt requested.',
  'stop.idle': 'Nothing is running right now.',

  'app.lobby': 'Tap the button to open agentoo.',
  'app.session': 'Tap the button to open this session in agentoo.',
  'app.noLink':
    'The app link is not set, so agentoo cannot be opened from here. Set it in agentoo under System → Telegram.',

  // The Jira task picker. A task it attaches belongs to the session from that
  // moment, like a file sent to the topic: the agent can use it right away.
  'task.pick': 'Pick Jira tasks to attach to this session.',
  'task.inSession': '📎 Already in this session:',
  'task.noJira':
    'This project has no Jira connection. Set it up in agentoo: project Settings → Jira.',
  'task.noLink':
    'The task picker opens from agentoo’s public address, which is not set. Set it in agentoo under System → Telegram.',
  'task.failed': 'Could not check this project’s Jira connection. Try again in a moment.',
  'attached.header': '📎 Attached to this session — the agent can use them right away:',
  'attached.more': '+{n} more',

  // A Jira draft's card (jira-cards.ts): what the agent wants to send to Jira,
  // with buttons to send or discard it here, and to edit it on its page.
  'jira.draft.create': '🎫 Draft · New {type} in {project}',
  'jira.draft.comment': '💬 Draft · Comment on {key}',
  'jira.draft.edit': '✏️ Draft · Change to {key}',
  'jira.sending': '⏳ Sending to Jira…',
  'jira.done.create': '✅ Created {key}',
  'jira.done.comment': '✅ Commented on {key}',
  'jira.done.edit': '✅ Changed {key}',
  'jira.discarded.create': '🗑 Discarded draft: new {type} in {project}',
  'jira.discarded.comment': '🗑 Discarded draft: comment on {key}',
  'jira.discarded.edit': '🗑 Discarded draft: change to {key}',
  'jira.replaced': '↪ This draft was changed; the newer version is further down.',
  'jira.assignee': 'Assignee: {name}',
  'jira.unassigned': 'Unassigned',
  'jira.priority': 'Priority: {name}',
  'jira.labels': 'Labels: {names}',
  'jira.components': 'Components: {names}',
  'jira.parent': 'Parent: {key}',
  'jira.fields': 'Fields: {names}',
  'jira.descriptionAppend': 'Added to the description:',
  'jira.descriptionReplace': 'The new description, replacing the old one:',
  'jira.noDescription': 'No description',
  'jira.cut': '… the rest is on the draft’s page',
  'jira.lastError': '⚠️ The last try failed: {error}',
  'jira.openInJira': 'Open in Jira',
  'jira.openComment': 'Open the comment',
  'btn.jiraCreate': '✅ Create in Jira',
  'btn.jiraPost': '✅ Post comment',
  'btn.jiraApply': '✅ Apply in Jira',
  'btn.jiraDiscard': '🗑 Discard',
  'btn.jiraEdit': '✏️ Edit',
  'btn.jiraSendAll': '▶ Send all ({n})',
  'toast.jiraCreated': 'Created {key}',
  'toast.jiraSent': 'Sent to Jira',
  'toast.jiraDiscarded': 'Discarded',
  'toast.jiraNotWaiting': 'This draft is not waiting any more',

  'lobby.hint':
    'This is the main chat. Use /new to start a session or /sessions to open one. To talk to a session, write in its topic.',
  'lobby.topicOnly': '{command} works inside a session topic.',
  'topic.wrongPlace': 'Use {command} in the main chat, outside any topic.',
  'topic.unbound':
    'This topic is not linked to a session. Use /new or /sessions in the main chat to create or open one.',
  'topic.deleted':
    'The session behind this topic was deleted in agentoo, so this topic is no longer linked. You can delete it.',
  'topic.welcome': 'Linked to {project} / {session}. Send your first message here.',
  'topic.linked': 'Linked to {project} / {session}.',
  'topic.autoLinked': 'New session linked automatically: {project} / {session}.',
  'topic.lastAnswer': 'Its last answer:',
  'session.untitled': 'new session',

  'new.noProjects':
    'No project is ready yet. Create one, or wait for its setup to finish, in agentoo.',
  'new.pickProject': 'Which project should the new session belong to?',
  'new.pickProjectTitled': 'New session “{title}”. Which project?',
  'new.noAgents':
    'The agent library has no orchestrator yet, so a session cannot be started. Add one in agentoo.',
  'new.pickAgent': 'Which agent should lead this session in {project}?',
  'new.creating': 'Creating the session…',
  'new.openTopic': 'Open the topic',
  'new.created': 'Started “{session}” in {project}: {link}',
  'new.createdNoLink': 'Started “{session}” in {project}. Its topic is in this chat.',
  'new.createFailed': 'Could not create the session: {reason}',
  'new.topicFailed':
    'The session was created, but Telegram would not create a topic for it ({reason}). Open it with /sessions once that is fixed.',

  'sessions.noProjects': 'There are no projects yet.',
  'sessions.pickProject': 'Which project’s sessions?',
  'sessions.none': '{project} has no sessions yet. Start one with /new.',
  'sessions.pick': 'Recent sessions in {project}:',
  'sessions.alreadyHere': 'That session is already open here: {link}',
  'sessions.alreadyHereNoLink': 'That session already has a topic in this chat.',
  'sessions.opened': 'Opened in {link}',
  'sessions.openedNoLink': 'Opened. Its topic is in this chat.',
  'sessions.openFailed': 'Could not open that session: {reason}',

  // Compaction: the session a compaction started is a second session, and the
  // old one stays usable, so neither topic is moved. Each one says where the
  // other is. `{link}` is the other topic, named like the topic itself.
  'compaction.intoNew': 'Compacted into a new session → {link}',
  'compaction.intoNewNoLink': 'Compacted into a new session. Its topic is in this chat.',
  'compaction.intoNewOffer': 'Compacted into a new session.',
  'compaction.continuedFrom': 'Continued from → {link}',
  'compaction.continuedFromNoLink':
    'Continued from the previous session, whose topic is in this chat.',

  'status.idle': 'idle',
  'status.queued': 'queued',
  'status.running': 'running',
  'status.interrupted': 'interrupted',
  'status.completed': 'done',
  'status.failed': 'failed',

  'send.failed': 'Could not send your message: {reason}',
  'error.generic': 'Something went wrong. Try again in a moment.',

  'file.tooBig': 'That file is over Telegram’s 20 MB limit for bots, so I cannot download it.',
  'file.rejected': 'The file was not attached: {reason}',
  'file.failed': 'Could not download the file from Telegram. Try sending it again.',
  'file.see': 'See the attached file.',
  'file.unsupported':
    'I can pass text, photos and documents to a session. This kind of message is not supported.',

  'outcome.limit': '⚠️ Stopped: turn limit reached',
  'outcome.apiError': '⚠️ Stopped: API error',
  'outcome.execError': '⚠️ Stopped: execution error',
  'outcome.budget': '⚠️ Stopped: budget exhausted',
  'outcome.failed': '❌ Failed',
  'outcome.stalled': '⚠️ Stalled',
  'outcome.interrupted': '⏹ Interrupted',
  'outcome.unknown': '⚠️ The turn ended without a clear result',
  'outcome.abandoned': '⚠️ The turn was abandoned',
  'outcome.stranded': '⚠️ The turn was lost: the worker stopped',

  // The status message of a running turn (progress.ts). Counts are written as
  // "label: n" so no phrase depends on how a number inflects, which Russian
  // would need a plural form for.
  'progress.working': 'Working',
  'progress.stepsCount': 'steps: {n}',
  'progress.plan': 'Plan',
  'progress.agents': 'Agents',
  'progress.agent': 'agent',
  'progress.background': 'Background',
  'progress.running': '{n} running',
  'progress.done': '{n} done',
  'progress.failed': '{n} failed',
  'progress.stopped': '{n} stopped',
  'progress.moreRunning': '+{n} more',
  'progress.recent': 'Recent',
  'progress.earlier': '… earlier steps: {n}',

  // What it turns into when the turn ends. The `Untimed` forms are for a turn
  // whose start is not known (a restart that could not tell which prompt it was
  // for): a duration would be made up, so none is given.
  'summary.done': '✅ Done in {time}',
  'summary.failed': '❌ Failed after {time}',
  'summary.stopped': '⏹ Stopped after {time}',
  'summary.doneUntimed': '✅ Done',
  'summary.failedUntimed': '❌ Failed',
  'summary.stoppedUntimed': '⏹ Stopped',
  'summary.agents': 'agents: {n}',

  'final.noText': 'Done (no text reply).',
  'final.offline': '(while the bot was offline)',
  'final.attached': 'full reply attached',

  'tombstone.notice':
    'This session was deleted in agentoo. This topic is no longer linked; you can delete it.',

  'allowlist.changed': 'The list of people allowed to use this bot changed.',
  'allowlist.added': 'Added: {users}',
  'allowlist.removed': 'Removed: {users}',
  'allowlist.hint': 'If you did not expect this, check the Telegram settings in agentoo.',
} as const

export type MessageKey = keyof typeof en

const ru: Record<MessageKey, string> = {
  'help.text':
    'Бот agentoo: управляйте сессиями agentoo из Telegram.\n\n' +
    'Каждая сессия — это тема этого чата. Пишите в теме, чтобы общаться с её сессией, и ответ придёт туда же.\n\n' +
    '/new [название] — начать сессию в одном из ваших проектов.\n' +
    '/sessions — открыть существующую сессию здесь отдельной темой.\n' +
    '/help — это сообщение.\n' +
    '/app — открыть agentoo.\n\n' +
    'Внутри темы: /auto, /code и /talk переключают режим (в режиме Авто каждое сообщение выполняется как Code или Разговор — смотря что в нём просят; Разговор — только чтение), /stop прерывает текущий ход, /task выбирает задачи Jira и добавляет их в сессию. ' +
    'Пока агент работает, сообщение со статусом показывает ход работы (план, помощники, последние шаги) и имеет кнопку «Стоп»; ' +
    'когда ход заканчивается, оно превращается в краткую сводку со свёрнутым списком всех шагов.',

  'btn.openApp': 'Открыть agentoo',
  'btn.openInApp': 'Открыть в приложении',
  'btn.openHere': 'Открыть здесь',
  'btn.openCompacted': 'Открыть сжатую сессию здесь',
  'btn.stop': '⏹ Стоп',
  'btn.chooseJira': '📎 Выбрать задачи Jira',
  'btn.jiraTasks': '📎 Задачи Jira',
  'btn.cancel': 'Отмена',
  'btn.prev': '‹ Назад',
  'btn.next': 'Ещё ›',
  'menu.cancelled': 'Отменено.',

  'toast.modeAuto': 'Режим: Авто',
  'toast.modeCode': 'Режим: Code',
  'toast.modeQa': 'Режим: Разговор (только чтение)',
  'toast.expired': 'Меню устарело. Отправьте команду ещё раз.',
  'toast.failed': 'Не получилось. Попробуйте ещё раз.',
  'toast.stopping': 'Останавливаю…',
  'toast.opening': 'Открываю…',
  'toast.sendNowGone': 'Вложения теперь сразу попадают в сессию. Просто отправьте сообщение.',

  'mode.name.auto': 'Авто',
  'mode.name.code': 'Code',
  'mode.name.qa': 'Разговор',
  'mode.current': 'Текущий режим: {mode}. Сменить: /auto, /code, /talk или кнопки ниже.',
  'mode.auto':
    'Режим: Авто. Каждое сообщение выполняется как Code или Разговор — смотря что в нём просят; если неясно, как Разговор.',
  'mode.code': 'Режим: Code. Агент работает как обычно.',
  'mode.qa': 'Режим: Разговор. Агент только отвечает и ничего не меняет.',

  'stop.requested': 'Прерывание запрошено.',
  'stop.idle': 'Сейчас ничего не выполняется.',

  'app.lobby': 'Нажмите кнопку, чтобы открыть agentoo.',
  'app.session': 'Нажмите кнопку, чтобы открыть эту сессию в agentoo.',
  'app.noLink':
    'Ссылка на приложение не задана, поэтому открыть agentoo отсюда нельзя. Задайте её в agentoo: Система → Telegram.',

  'task.pick': 'Выберите задачи Jira, чтобы добавить их в эту сессию.',
  'task.inSession': '📎 Уже в этой сессии:',
  'task.noJira':
    'У этого проекта нет подключения к Jira. Настройте его в agentoo: настройки проекта → Jira.',
  'task.noLink':
    'Выбор задач открывается по публичному адресу agentoo, а он не задан. Задайте его в agentoo: Система → Telegram.',
  'task.failed': 'Не удалось проверить подключение проекта к Jira. Попробуйте ещё раз чуть позже.',
  'attached.header': '📎 Добавлено в сессию — агент может пользоваться сразу:',
  'attached.more': 'ещё {n}',

  'jira.draft.create': '🎫 Черновик · Новый {type} в {project}',
  'jira.draft.comment': '💬 Черновик · Комментарий к {key}',
  'jira.draft.edit': '✏️ Черновик · Изменение {key}',
  'jira.sending': '⏳ Отправляю в Jira…',
  'jira.done.create': '✅ Создана {key}',
  'jira.done.comment': '✅ Комментарий к {key} оставлен',
  'jira.done.edit': '✅ {key} изменена',
  'jira.discarded.create': '🗑 Черновик отменён: новый {type} в {project}',
  'jira.discarded.comment': '🗑 Черновик отменён: комментарий к {key}',
  'jira.discarded.edit': '🗑 Черновик отменён: изменение {key}',
  'jira.replaced': '↪ Черновик изменился, новая версия ниже.',
  'jira.assignee': 'Исполнитель: {name}',
  'jira.unassigned': 'Без исполнителя',
  'jira.priority': 'Приоритет: {name}',
  'jira.labels': 'Метки: {names}',
  'jira.components': 'Компоненты: {names}',
  'jira.parent': 'Родитель: {key}',
  'jira.fields': 'Поля: {names}',
  'jira.descriptionAppend': 'Добавляется в описание:',
  'jira.descriptionReplace': 'Новое описание вместо старого:',
  'jira.noDescription': 'Без описания',
  'jira.cut': '… остальное на странице черновика',
  'jira.lastError': '⚠️ Прошлая попытка не удалась: {error}',
  'jira.openInJira': 'Открыть в Jira',
  'jira.openComment': 'Открыть комментарий',
  'btn.jiraCreate': '✅ Создать в Jira',
  'btn.jiraPost': '✅ Отправить комментарий',
  'btn.jiraApply': '✅ Применить в Jira',
  'btn.jiraDiscard': '🗑 Отменить',
  'btn.jiraEdit': '✏️ Изменить',
  'btn.jiraSendAll': '▶ Отправить все ({n})',
  'toast.jiraCreated': 'Создана {key}',
  'toast.jiraSent': 'Отправлено в Jira',
  'toast.jiraDiscarded': 'Отменено',
  'toast.jiraNotWaiting': 'Этот черновик уже не ждёт отправки',

  'lobby.hint':
    'Это главный чат. /new начинает сессию, /sessions открывает существующую. Чтобы поговорить с сессией, пишите в её теме.',
  'lobby.topicOnly': '{command} работает внутри темы сессии.',
  'topic.wrongPlace': 'Команду {command} нужно отправлять в главном чате, вне тем.',
  'topic.unbound':
    'Эта тема не связана с сессией. Создайте или откройте сессию командами /new или /sessions в главном чате.',
  'topic.deleted':
    'Сессия этой темы удалена в agentoo, поэтому тема больше не связана с сессией. Её можно удалить.',
  'topic.welcome': 'Связано: {project} / {session}. Напишите здесь первое сообщение.',
  'topic.linked': 'Связано: {project} / {session}.',
  'topic.autoLinked': 'Новая сессия подключена автоматически: {project} / {session}.',
  'topic.lastAnswer': 'Её последний ответ:',
  'session.untitled': 'новая сессия',

  'new.noProjects':
    'Пока нет готовых проектов. Создайте проект в agentoo или дождитесь окончания его настройки.',
  'new.pickProject': 'К какому проекту относится новая сессия?',
  'new.pickProjectTitled': 'Новая сессия «{title}». Какой проект?',
  'new.noAgents':
    'В библиотеке агентов нет ни одного оркестратора, поэтому сессию начать нельзя. Добавьте его в agentoo.',
  'new.pickAgent': 'Какой агент будет вести эту сессию в проекте {project}?',
  'new.creating': 'Создаю сессию…',
  'new.openTopic': 'Открыть тему',
  'new.created': 'Сессия «{session}» запущена в проекте {project}: {link}',
  'new.createdNoLink': 'Сессия «{session}» запущена в проекте {project}. Её тема — в этом чате.',
  'new.createFailed': 'Не удалось создать сессию: {reason}',
  'new.topicFailed':
    'Сессия создана, но Telegram не дал создать для неё тему ({reason}). Откройте её через /sessions, когда это будет исправлено.',

  'sessions.noProjects': 'Проектов пока нет.',
  'sessions.pickProject': 'Сессии какого проекта?',
  'sessions.none': 'В проекте {project} пока нет сессий. Начните одну командой /new.',
  'sessions.pick': 'Последние сессии проекта {project}:',
  'sessions.alreadyHere': 'Эта сессия уже открыта здесь: {link}',
  'sessions.alreadyHereNoLink': 'У этой сессии уже есть тема в этом чате.',
  'sessions.opened': 'Открыто в {link}',
  'sessions.openedNoLink': 'Открыто. Её тема — в этом чате.',
  'sessions.openFailed': 'Не удалось открыть сессию: {reason}',

  'compaction.intoNew': 'Сжато в новую сессию → {link}',
  'compaction.intoNewNoLink': 'Сжато в новую сессию. Её тема — в этом чате.',
  'compaction.intoNewOffer': 'Сжато в новую сессию.',
  'compaction.continuedFrom': 'Продолжение сессии → {link}',
  'compaction.continuedFromNoLink': 'Продолжение предыдущей сессии, её тема — в этом чате.',

  'status.idle': 'ожидает',
  'status.queued': 'в очереди',
  'status.running': 'работает',
  'status.interrupted': 'прервана',
  'status.completed': 'готово',
  'status.failed': 'ошибка',

  'send.failed': 'Не удалось отправить сообщение: {reason}',
  'error.generic': 'Что-то пошло не так. Попробуйте ещё раз чуть позже.',

  'file.tooBig': 'Файл больше 20 МБ — это лимит Telegram для ботов, скачать его я не могу.',
  'file.rejected': 'Файл не прикреплён: {reason}',
  'file.failed': 'Не удалось скачать файл из Telegram. Попробуйте отправить его ещё раз.',
  'file.see': 'См. прикреплённый файл.',
  'file.unsupported':
    'В сессию я могу передать текст, фото и документы. Сообщения такого вида не поддерживаются.',

  'outcome.limit': '⚠️ Остановлено: достигнут лимит ходов',
  'outcome.apiError': '⚠️ Остановлено: ошибка API',
  'outcome.execError': '⚠️ Остановлено: ошибка выполнения',
  'outcome.budget': '⚠️ Остановлено: бюджет исчерпан',
  'outcome.failed': '❌ Ошибка',
  'outcome.stalled': '⚠️ Работа застопорилась',
  'outcome.interrupted': '⏹ Прервано',
  'outcome.unknown': '⚠️ Ход завершился без внятного результата',
  'outcome.abandoned': '⚠️ Ход был брошен',
  'outcome.stranded': '⚠️ Ход потерян: воркер остановился',

  'progress.working': 'Работаю',
  'progress.stepsCount': 'шагов: {n}',
  'progress.plan': 'План',
  'progress.agents': 'Агенты',
  'progress.agent': 'агент',
  'progress.background': 'Фоновые задачи',
  'progress.running': 'работают: {n}',
  'progress.done': 'готово: {n}',
  'progress.failed': 'с ошибкой: {n}',
  'progress.stopped': 'остановлено: {n}',
  'progress.moreRunning': 'ещё {n}',
  'progress.recent': 'Недавнее',
  'progress.earlier': '… ранее шагов: {n}',

  'summary.done': '✅ Готово за {time}',
  'summary.failed': '❌ Ошибка через {time}',
  'summary.stopped': '⏹ Остановлено через {time}',
  'summary.doneUntimed': '✅ Готово',
  'summary.failedUntimed': '❌ Ошибка',
  'summary.stoppedUntimed': '⏹ Остановлено',
  'summary.agents': 'агентов: {n}',

  'final.noText': 'Готово (без текстового ответа).',
  'final.offline': '(пока бот был недоступен)',
  'final.attached': 'полный ответ во вложении',

  'tombstone.notice':
    'Эта сессия удалена в agentoo. Тема больше не связана с сессией; её можно удалить.',

  'allowlist.changed': 'Список людей с доступом к этому боту изменился.',
  'allowlist.added': 'Добавлены: {users}',
  'allowlist.removed': 'Удалены: {users}',
  'allowlist.hint': 'Если вы этого не ожидали, проверьте настройки Telegram в agentoo.',
}

const catalogs: Record<Locale, Record<MessageKey, string>> = { en, ru }

/** The language a user's messages are in: Russian for `ru`, `ru-RU` and the
 * like, English for everything else, including a user Telegram told us nothing
 * about. */
export function localeOf(languageCode: string | null | undefined): Locale {
  return languageCode?.trim().toLowerCase().startsWith('ru') ? 'ru' : 'en'
}

export type MessageParams = Record<string, string | number>

const PLACEHOLDER = /\{(\w+)\}/g

/** The names a template takes, for checking that two catalogs agree. */
export function placeholdersOf(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER)].map((match) => match[1] as string)
}

/** The catalog entry itself, for the checks that compare catalogs. */
export function templateOf(locale: Locale, key: MessageKey): string {
  return catalogs[locale][key]
}

export const messageKeys = Object.keys(en) as MessageKey[]

/** `key` in `locale` as plain text. A placeholder with no value is left as
 * written, so a missing argument shows up on screen instead of as "undefined". */
export function t(locale: Locale, key: MessageKey, params: MessageParams = {}): string {
  return catalogs[locale][key].replace(PLACEHOLDER, (whole, name: string) => {
    const value = params[name]
    return value === undefined ? whole : String(value)
  })
}

/**
 * `key` in `locale`, escaped for parse_mode HTML. `params` are escaped like the
 * rest of the text; `html` carries pieces that are already markup (a link the
 * caller built from escaped parts) and are inserted as they are.
 */
export function tHtml(
  locale: Locale,
  key: MessageKey,
  params: MessageParams = {},
  html: Record<string, string> = {},
): string {
  const template = catalogs[locale][key]
  let out = ''
  let last = 0
  for (const match of template.matchAll(PLACEHOLDER)) {
    out += escapeHtml(template.slice(last, match.index))
    const name = match[1] as string
    const markup = html[name]
    if (markup !== undefined) out += markup
    else {
      const value = params[name]
      out += escapeHtml(value === undefined ? match[0] : String(value))
    }
    last = match.index + match[0].length
  }
  return out + escapeHtml(template.slice(last))
}
