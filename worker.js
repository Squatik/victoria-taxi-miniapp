// Cloudflare Worker: Victoria Taxi Telegram bot webhook
// Set secrets: BOT_TOKEN, MINI_APP_URL, DISPATCHER_CHAT_ID (optional but recommended)

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Victoria Taxi bot is running');
    const update = await request.json();
    const message = update.message;
    if (!message) return new Response('ok');

    const chatId = message.chat?.id;
    const text = message.text || '';
    if (text.startsWith('/start')) {
      await sendMessage(env.BOT_TOKEN, chatId,
        'Здравствуйте! Это бот такси «Виктория» 🚕\n\nНажмите кнопку ниже, чтобы оформить заказ. Если нужна помощь — позвоните +7 (920) 602-70-70.',
        { keyboard: [[{ text: '🚕 Заказать такси', web_app: { url: env.MINI_APP_URL } }]], resize_keyboard: true, is_persistent: true });
      return new Response('ok');
    }
    if (text.startsWith('/id')) {
      await sendMessage(env.BOT_TOKEN, chatId, `Ваш Telegram chat ID: ${chatId}`);
      return new Response('ok');
    }
    if (message.web_app_data?.data) {
      let order;
      try { order = JSON.parse(message.web_app_data.data); }
      catch { await sendMessage(env.BOT_TOKEN, chatId, 'Не удалось прочитать заявку. Позвоните диспетчеру: +7 (920) 602-70-70.'); return new Response('ok'); }
      const clean = (v, max=500) => String(v || '—').replace(/[<>]/g, '').slice(0, max);
      const orderText = [
        '🚕 НОВАЯ ЗАЯВКА — ТАКСИ «ВИКТОРИЯ»',
        `Имя: ${clean(order.name,60)}`,
        `Телефон: ${clean(order.phone,25)}`,
        `Откуда: ${clean(order.from,180)}`,
        `Куда: ${clean(order.to,180)}`,
        `Оплата: ${clean(order.payment,100)}`,
        `Время: ${clean(order.when,100)}`,
        `Комментарий: ${clean(order.comment,500)}`,
        `Telegram ID клиента: ${chatId}`
      ].join('\n');
      if (env.DISPATCHER_CHAT_ID) {
        await sendMessage(env.BOT_TOKEN, env.DISPATCHER_CHAT_ID, orderText);
        await sendMessage(env.BOT_TOKEN, chatId, '✅ Заявка отправлена диспетчеру. Ожидайте звонка для подтверждения.');
      } else {
        await sendMessage(env.BOT_TOKEN, chatId, 'Заявка получена, но диспетчер ещё не подключён. Позвоните +7 (920) 602-70-70.');
      }
      return new Response('ok');
    }
    await sendMessage(env.BOT_TOKEN, chatId, 'Чтобы заказать такси, нажмите /start.');
    return new Response('ok');
  }
};

async function sendMessage(token, chatId, text, replyMarkup) {
  const body = { chat_id: chatId, text };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!response.ok) console.error('Telegram sendMessage failed', await response.text());
}
