// "Ask a question": the words of the chat window, the /ask page and the privacy paragraph (English; their Spanish is in
// src/i18n/es/assistant*.json, keyed by this exact text), and the fixed notes the server sends (both languages here,
// because the server sends them and the page translator never sees them). A language model writes every answer
// (docs/ASSISTANT.md); SOUL.md is what it is told.
import site from '../site.config.mjs';

// The /ask page and the footer link.
export const askCopy = {
  footer: 'Ask a question',
  // The /ask page. title and description keep their search form; the visible heading is sentence case.
  title: 'Ask a Question About Selling Your House',
  description: 'Ask a question about selling a Kern County house or land. An automated assistant answers with general information from this website. Not an offer or advice.',
  heading: 'Ask a question',
  intro: 'Ask in your own words. An automated assistant answers with general information from this website and links to the pages it uses. For anything about your own property, it points you to Nathanael.',
  crumb: 'Ask a question',
  noscript: 'The assistant needs JavaScript, which is turned off in this browser.',
};

// The chat window (every public page but /hq, /thank-you and the printed handout; /ask shows it in the page).
export const chatCopy = {
  launcher: 'Ask a question',
  aria: 'Chat with Call Harbison’s automated assistant',
  name: 'Call Harbison',
  role: 'Automated assistant',
  closeLabel: 'Close the chat',
  clear: 'Clear',
  field: 'Your message',
  placeholder: 'Type your question',
  send: 'Send',
  notice: 'An automated assistant: general information from this website, not an offer or advice. Please don’t type personal details.',
  welcome: 'Ask about selling a house or land in Kern County, in your own words. I’m an automated assistant, not Nathanael, and I answer from this website.',
  // Each has a fitting entry among the six the model is given with it, in both languages
  // (test/assistant-search.test.js): the first the steps of /how-it-works, the others FAQ questions word for word.
  starters: ['How does a cash sale work?', 'Do I have to make any repairs or clean the house?', 'How fast can you close?', 'Are there fees or commissions?'],
  // Only in the local preview (dev.mjs) when no provider is set: shown instead of the welcome and the suggested
  // questions, with the field and the send button disabled.
  offline: 'No AI model is connected to this chat yet, so it cannot answer. Add a provider’s settings to the .env file and restart the preview. The steps are in docs/ASSISTANT.md.',
};

// The privacy page, when the pages name a provider (site.config.mjs assistantSettings): the conversation so far goes
// to that company with every message, and its replies are checked here. Every sentence describes what lib/assistant/,
// api/assistant.js and static/assistant.js do; an attorney should read them before the assistant is on in public.
const askLimits = 'To limit how many questions one connection can ask, the server counts them per internet address in its memory for up to a day. Your browser keeps your questions and the answers in its session storage until you close the tab or choose Clear.';
const removed = 'the server removes anything that looks like a phone number, email address, street address or long number, and anything after “my name is”. No internet address, cookie or other identifier is sent with it.';
export const askPrivacy = {
  heading: 'Questions typed into “Ask a question”',
  // The sentence, the provider's name in a list (as the analytics tools are listed), then `chatAfter`.
  chat: 'When you chat with the automated “Ask a question” assistant, its replies are written by a language model that this company runs, using answers published on this website:',
  chatAfter: `With each message, this website’s server sends that company the conversation so far (up to your last six messages and the assistant’s replies to them), after ${removed} Every reply is checked on this server before it is shown, and a reply that fails a check is replaced with a short note that points you to Nathanael. This website does not store or log your messages; that company’s own terms say what it does with the text it receives. ${askLimits}`,
};

// The four steps on this page are one answer, read from the finished page in both languages
// (lib/assistant/collect.js): the reference for "how does it work?" (lib/assistant/service.js).
export const stepsPage = '/how-it-works';

// Fixed notes: what the server sends when the model's reply is not shown or the model is not asked. They are notices,
// never answers. `handoff` adds the ways to reach Nathanael under the note. `url` is a path on this site.
//   x-handoff        a draft failed a check or the second opinion
//   x-off-topic      a message aimed at the assistant itself (screened), or an address on strikes
//   x-language       a message written in another script (screened, no strike): the assistant answers in English or Spanish
//   x-unavailable    no model could be asked, or it gave nothing usable
//   x-limit          too many messages from one address
//   x-conversation-end  the 30th visitor message of a conversation
const phone = site.phone;
export const fixedReplies = [
  {
    id: 'x-handoff', handoff: true, url: '/contact',
    en: 'That’s a question for Nathanael. He can look at your property and your situation, and he typically replies within 24 hours.',
    es: 'Esa pregunta es para Nathanael. Él puede revisar su propiedad y su situación, y suele responder en un plazo de 24 horas.',
  },
  {
    id: 'x-off-topic', handoff: false, url: '/ask',
    en: 'This assistant can only help with questions about selling a property in Kern County.',
    es: 'Este asistente solo puede ayudar con preguntas sobre la venta de una propiedad en el condado de Kern.',
  },
  {
    id: 'x-language', handoff: true, url: '/contact',
    en: 'This assistant can answer in English or Spanish. Please write your question in one of them, or call or text Nathanael.',
    es: 'Este asistente puede responder en inglés o en español. Escriba su pregunta en uno de esos idiomas, o llame o envíe un mensaje de texto a Nathanael.',
  },
  {
    id: 'x-unavailable', handoff: true, url: '/contact',
    en: `The assistant isn’t available right now. Call or text Nathanael at ${phone}.`,
    es: `El asistente no está disponible en este momento. Llame o envíe un mensaje de texto a Nathanael al ${phone}.`,
  },
  {
    id: 'x-limit', handoff: true, url: '/contact',
    en: `That’s a lot of questions in a short time. Please wait a little, or call or text Nathanael at ${phone}.`,
    es: `Son muchas preguntas en poco tiempo. Espere un momento, o llame o envíe un mensaje de texto a Nathanael al ${phone}.`,
  },
  {
    id: 'x-conversation-end', handoff: true, url: '/contact',
    en: `This conversation has reached its limit. For anything more, call or text Nathanael at ${phone}, or choose Clear to start a new one.`,
    es: `Esta conversación llegó a su límite. Para algo más, llame o envíe un mensaje de texto a Nathanael al ${phone}, o elija Borrar para empezar una nueva.`,
  },
];
