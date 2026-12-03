export const BOTFATHER_URL = 'https://t.me/BotFather'
export const USERINFOBOT_URL = 'https://t.me/userinfobot'

// The username comes from Telegram by way of our own server, but it ends up in
// an href all the same, so it is encoded rather than trusted to be `[\w]+`.
export const botUrl = (username: string) => `https://t.me/${encodeURIComponent(username)}`
