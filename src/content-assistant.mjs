// "Ask a question": the words of the chat window, the field after each FAQ list, the /ask page and the privacy
// paragraph (English; their Spanish is in src/i18n/es/assistant.json, keyed by this exact text), and the fixed replies
// the server sends (both languages here, because the server sends them and the page translator never sees them).
// docs/ASSISTANT.md explains the three modes (chat, answers, search) and the guardrails.
import site from '../site.config.mjs';

// The field after each FAQ list, and the /ask page.
export const askCopy = {
  label: 'Ask your own question',
  automated: '(automated answers)',
  hint: 'An automated assistant answers with general information from this website, not an offer or advice. Please don’t type names, phone numbers or addresses here.',
  button: 'Ask',
  clear: 'Clear',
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
  // Each is answered by the website's own text without a model, in both languages (test/assistant-search.test.js):
  // the first by the steps of /how-it-works, the others are FAQ questions word for word.
  starters: ['How does a cash sale work?', 'Do I have to make any repairs or clean the house?', 'How fast can you close?', 'Are there fees or commissions?'],
};

// The privacy page, in the wording for the mode the pages were built with (site.config.mjs assistantSettings):
//   no provider named: nothing leaves the server (search only);
//   "answers": the question, with up to six earlier ones, goes to the named provider, and only website text is shown;
//   "chat": the conversation so far goes to the named provider with every message, and its replies are checked.
// Every sentence describes what lib/assistant/, api/assistant.js and static/assistant.js do; an attorney should read
// them before the assistant is on in public.
const askLimits = 'To limit how many questions one connection can ask, the server counts them per internet address in its memory for up to a day. Your browser keeps your questions and the answers in its session storage until you close the tab or choose Clear.';
const removed = 'the server removes anything that looks like a phone number, email address, street address or long number, and anything after “my name is”. No internet address, cookie or other identifier is sent with it.';
export const askPrivacy = {
  heading: 'Questions typed into “Ask a question”',
  local: `When you type a question into the automated “Ask a question” assistant, this website’s own server matches it to an answer already published here and shows you that answer. Your question is not sent to any other company, and the server does not store or log it. ${askLimits}`,
  // A provider named: the sentence, the provider's name in a list (as the analytics tools are listed), then `after`.
  sent: 'When you type a question into the automated “Ask a question” assistant, only this website’s own text is shown to you in reply. To find the published answer that matches, this website’s server may send your question, with up to six of your earlier questions from this visit, to this company, which runs a language model:',
  after: `Before a question leaves this server, ${removed} This website does not store or log your questions; that company’s own terms say what it does with the text it receives. ${askLimits}`,
  chat: 'When you chat with the automated “Ask a question” assistant, its replies are written by a language model that this company runs, using answers published on this website:',
  chatAfter: `With each message, this website’s server sends that company the conversation so far (up to your last six messages and the assistant’s replies to them), after ${removed} Every reply is checked on this server before it is shown, and a reply that fails a check is replaced with this website’s own text. This website does not store or log your messages; that company’s own terms say what it does with the text it receives. ${askLimits}`,
};

// The four steps on this page are one answer, read from the finished page in both languages
// (lib/assistant/collect.js): what the assistant says to "how does it work?" (lib/assistant/service.js).
export const stepsPage = '/how-it-works';

// Fixed replies. `topic` is what the search and the model see for a reply that can be a candidate (search: true);
// it is never shown. `handoff` adds the ways to reach Nathanael under the reply. `url` is a path on this site.
const phone = site.phone;
export const fixedReplies = [
  {
    id: 'x-greeting', handoff: false, search: false, url: '/ask',
    en: 'Ask a question about selling a house or land in Kern County, in your own words, and this assistant will show you what this website says about it.',
    es: 'Haga una pregunta sobre la venta de una casa o un terreno en el condado de Kern, con sus propias palabras, y este asistente le mostrará lo que dice este sitio al respecto.',
  },
  {
    id: 'x-handoff', handoff: true, search: false, url: '/contact',
    en: 'That’s a question for Nathanael. This website doesn’t answer it directly, and he can look at your property and your situation. He typically replies within 24 hours.',
    es: 'Esa pregunta es para Nathanael. Este sitio no la responde directamente, y él puede revisar su propiedad y su situación. Suele responder en un plazo de 24 horas.',
  },
  {
    id: 'x-off-topic', handoff: false, search: false, url: '/ask',
    en: 'This assistant can only help with questions about selling a property in Kern County.',
    es: 'Este asistente solo puede ayudar con preguntas sobre la venta de una propiedad en el condado de Kern.',
  },
  {
    id: 'x-contact', handoff: true, search: true, url: '/contact',
    topic: {
      en: 'How do I reach Nathanael? Contact, phone number, call, text, email, talk to someone, office hours, reach a person',
      es: '¿Cómo me comunico con Nathanael? Contacto, número de teléfono, llamar, mensaje de texto, correo electrónico, hablar con alguien, comunicarme',
    },
    en: `Call or text Nathanael at ${phone}, or email ${site.email}. You can also send the property address with the form. He typically replies within 24 hours.`,
    es: `Llame o envíe un mensaje de texto a Nathanael al ${phone}, o escriba a ${site.email}. También puede enviar la dirección de la propiedad con el formulario. Suele responder en un plazo de 24 horas.`,
  },
  {
    id: 'x-about', handoff: false, search: true, url: '/ask',
    topic: {
      en: 'Is this a bot? Am I talking to a real person, a robot, AI or Nathanael? Who answers these questions? What is this assistant?',
      es: '¿Es un bot? ¿Hablo con una persona real, un robot, inteligencia artificial o Nathanael? ¿Quién responde estas preguntas? ¿Qué es este asistente?',
    },
    en: 'This is an automated assistant, not a person and not Nathanael. It answers from what this website says and links to the pages it uses. For anything about your own property, it points you to Nathanael.',
    es: 'Este es un asistente automático, no una persona ni Nathanael. Responde con lo que dice este sitio y enlaza las páginas que usa. Para cualquier cosa sobre su propia propiedad, le indica que hable con Nathanael.',
  },
  {
    id: 'x-unavailable', handoff: true, search: false, url: '/contact',
    en: `The assistant isn’t available right now. Call or text Nathanael at ${phone}.`,
    es: `El asistente no está disponible en este momento. Llame o envíe un mensaje de texto a Nathanael al ${phone}.`,
  },
  {
    id: 'x-limit', handoff: true, search: false, url: '/contact',
    en: `That’s a lot of questions in a short time. Please wait a little, or call or text Nathanael at ${phone}.`,
    es: `Son muchas preguntas en poco tiempo. Espere un momento, o llame o envíe un mensaje de texto a Nathanael al ${phone}.`,
  },
  {
    id: 'x-conversation-end', handoff: true, search: false, url: '/contact',
    en: `This conversation has reached its limit. For anything more, call or text Nathanael at ${phone}, or choose Clear to start a new one.`,
    es: `Esta conversación llegó a su límite. Para algo más, llame o envíe un mensaje de texto a Nathanael al ${phone}, o elija Borrar para empezar una nueva.`,
  },
];
