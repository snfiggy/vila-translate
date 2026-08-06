require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { Telegraf } = require('telegraf');
const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const https = require('https');
const http = require('http');

const bot = new Telegraf(process.env.LB_BOT_TOKEN);
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ElevenLabs config
const XI_API_KEY = process.env.LB_ELEVENLABS_API_KEY;
const TTS_MODEL = 'eleven_multilingual_v2';

// Voice IDs per target language
// TODO: Replace these placeholder voice IDs with your actual ElevenLabs voice IDs
const VOICES = {
  en: 'CwhRBWXzGAHq8TQ4Fs17',  // Roger — male, for English output
  me: 'VR6AewLTigWG4xSOukaG',  // Arnold — male, for Montenegrin output
  // --- New languages ---
  fr: 'PLACEHOLDER_FR_VOICE_ID',  // French
  es: 'PLACEHOLDER_ES_VOICE_ID',  // Spanish
  ru: 'PLACEHOLDER_RU_VOICE_ID',  // Russian
  el: 'PLACEHOLDER_EL_VOICE_ID',  // Greek
};

const LANGUAGES = [
  { code: 'me', flag: '🇲🇪', name: 'Montenegrin' },
  { code: 'fr', flag: '🇫🇷', name: 'French' },
  { code: 'es', flag: '🇪🇸', name: 'Spanish' },
  { code: 'ru', flag: '🇷🇺', name: 'Russian' },
  { code: 'el', flag: '🇬🇷', name: 'Greek' },
];

const USER_PREFS_FILE = path.join(__dirname, '../data/user_prefs.json');

// --- Preference persistence ---
function loadPrefs() {
  try {
    if (fs.existsSync(USER_PREFS_FILE)) {
      return JSON.parse(fs.readFileSync(USER_PREFS_FILE, 'utf8'));
    }
  } catch (e) { /* ignore */ }
  return {};
}

function savePrefs(prefs) {
  try {
    const dir = path.dirname(USER_PREFS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(USER_PREFS_FILE, JSON.stringify(prefs, null, 2));
  } catch (e) {
    console.error('[Vila] Failed to save prefs:', e.message);
  }
}

function getUserPref(userId) {
  const prefs = loadPrefs();
  return prefs[userId] || { targetLang: 'fr' };
}

function setUserPref(userId, targetLang) {
  const prefs = loadPrefs();
  prefs[userId] = { targetLang };
  savePrefs(prefs);
}

// --- Language picker keyboard ---
function languagePicker(currentTarget) {
  const { InlineKeyboard } = require('telegraf/types');
  const rows = LANGUAGES.map((lang) => {
    const check = lang.code === currentTarget ? ' ✅' : '';
    return [{ text: `${lang.flag} ${lang.name}${check}`, callback_data: `lang_${lang.code}` }];
  });
  return { inline_keyboard: rows };
}

// --- Language detection ---
async function detectLanguage(text) {
  const detectCompletion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      {
        role: 'system',
        content:
          "Detect the language of the user's voice message. Reply with ONLY one word:\n" +
          '"en" if English\n' +
          '"me" if Montenegrin, Serbian, Croatian, or Bosnian\n' +
          '"fr" if French\n' +
          '"es" if Spanish\n' +
          '"ru" if Russian\n' +
          '"el" if Greek\n' +
          'No explanation. Just one word.',
      },
      { role: 'user', content: text },
    ],
    max_tokens: 10,
    temperature: 0,
  });
  const raw = detectCompletion.choices[0].message.content.trim().toLowerCase();

  // Match known codes
  const langs = ['en', 'me', 'fr', 'es', 'ru', 'el'];
  for (const l of langs) {
    if (raw.startsWith(l)) return l;
  }
  return 'en';
}

// --- Translation ---
async function translate(text, fromLang, toLang) {
  const langNames = { en: 'English', me: 'Montenegrin', fr: 'French', es: 'Spanish', ru: 'Russian', el: 'Greek' };
  const completion = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      {
        role: 'system',
        content: `You are a professional translator. Translate accurately and naturally. Keep the same tone (casual → casual, formal → formal). Output ONLY the translation, nothing else.`,
      },
      { role: 'user', content: `Translate from ${langNames[fromLang]} to ${langNames[toLang]}: ${text}` },
    ],
    max_tokens: 1024,
    temperature: 0.3,
  });
  return completion.choices[0].message.content.trim();
}

// --- Download helper ---
function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const protocol = url.startsWith('https') ? https : http;
    protocol.get(url, (response) => {
      if (response.statusCode === 301 || response.statusCode === 302) {
        file.close();
        fs.unlinkSync(dest);
        return downloadFile(response.headers.location, dest).then(resolve).catch(reject);
      }
      if (response.statusCode !== 200) {
        file.close();
        return reject(new Error(`HTTP ${response.statusCode}`));
      }
      response.pipe(file);
      file.on('finish', () => { file.close(); resolve(); });
    }).on('error', (err) => {
      fs.unlinkSync(dest);
      reject(err);
    });
  });
}

// ElevenLabs TTS — returns path to downloaded MP3
async function elevenLabsTTS(text, voiceId, filename) {
  const postData = JSON.stringify({
    text,
    model_id: TTS_MODEL,
    voice_settings: { stability: 0.5, similarity_boost: 0.75 },
  });

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.elevenlabs.io',
        path: `/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
        method: 'POST',
        headers: {
          'xi-api-key': XI_API_KEY,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => reject(new Error(`ElevenLabs ${res.statusCode}: ${body}`)));
          return;
        }
        const file = fs.createWriteStream(filename);
        res.pipe(file);
        file.on('finish', () => { file.close(); resolve(filename); });
      }
    );
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

// --- Helpers ---
function langFlag(code) {
  const lang = LANGUAGES.find((l) => l.code === code);
  return lang ? lang.flag : '🌐';
}

// --- Shared audio processing ---
async function processAudio(ctx, mediaType) {
  const userId = ctx.from.id;
  const media = ctx.message[mediaType];

  if (!media) return;

  // For documents, verify it's an audio file
  if (mediaType === 'document') {
    const mimeType = media.mime_type || '';
    if (!mimeType.startsWith('audio/') && !['voice/ogg', 'audio/mpeg', 'audio/mp3'].includes(mimeType)) {
      return; // Not an audio document — ignore
    }
  }

  const fileSize = media.file_size || 0;
  if (fileSize > 15 * 1024 * 1024) {
    return ctx.reply('Audio file is too large. Please send a shorter one.').catch(() => {});
  }

  let oggPath, mp3Path;
  try {
    let fileLink;
    try {
      fileLink = await ctx.telegram.getFileLink(media.file_id);
    } catch (linkErr) {
      console.error('[Vila] getFileLink error:', linkErr.message);
      return ctx.reply('Failed to get audio file. Please try again.').catch(() => {});
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await fetch(fileLink, { signal: controller.signal });
    } catch (fetchErr) {
      clearTimeout(timeout);
      console.error('[Vila] fetch error:', fetchErr.message);
      return ctx.reply('Failed to download audio. Please try again.').catch(() => {});
    }
    clearTimeout(timeout);
    if (!response.ok) {
      return ctx.reply('Failed to download audio. Please try again.').catch(() => {});
    }
    const arrayBuffer = await response.arrayBuffer();
    const audioBuffer = Buffer.from(arrayBuffer);

    oggPath = path.join(__dirname, `temp_${userId}_${Date.now()}.ogg`);
    mp3Path = path.join(__dirname, `temp_${userId}_${Date.now()}.mp3`);
    fs.writeFileSync(oggPath, audioBuffer);

    // Progress indicator
    let statusMsg;
    try {
      statusMsg = await ctx.reply('🎙️ Transcribing...');
    } catch (e) { /* ignore */ }

    // Convert OGG → MP3 (or passthrough if already MP3)
    await new Promise((resolve, reject) => {
      require('child_process').exec(
        `ffmpeg -y -i "${oggPath}" -acodec libmp3lame -q:a 2 "${mp3Path}"`,
        (err) => (err ? reject(err) : resolve())
      );
    });

    // Transcribe (with 120s timeout for long audio)
    let text;
    try {
      const transcript = await Promise.race([
        openai.audio.transcriptions.create({
          file: fs.createReadStream(mp3Path),
          model: 'gpt-4o-mini-transcribe',
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Whisper timeout')), 300000)
        ),
      ]);
      text = transcript.text.trim();
    } catch (whisperErr) {
      console.error('[Vila] Whisper error:', whisperErr.message);
      return ctx.reply('Audio is too long or processing failed. Try a shorter clip.').catch(() => {});
    }
    console.log(`[Vila] user=${userId} | "${text.substring(0, 80)}"`);

    if (!text) {
      return ctx.reply('Could not understand the audio. Please try again.').catch(() => {});
    }

    // Get user's target language preference
    const { targetLang } = getUserPref(userId);

    // Detect source language
    const detectedLang = await detectLanguage(text);

    // If source is English → translate to user's target language
    // If source is NOT English → translate to English
    let translateFrom, translateTo;
    if (detectedLang === 'en') {
      translateFrom = 'en';
      translateTo = targetLang;
    } else {
      translateFrom = detectedLang;
      translateTo = 'en';
    }

    const langNames = { en: 'English', me: 'Montenegrin', fr: 'French', es: 'Spanish', ru: 'Russian', el: 'Greek' };

    // Update status
    if (statusMsg) {
      const fromFlag = langFlag(translateFrom);
      const toFlag = langFlag(translateTo);
      ctx.telegram.editMessageText(statusMsg.chat.id, statusMsg.message_id, null,
        `${fromFlag} ${langNames[translateFrom]} → ${toFlag} ${langNames[translateTo]} — Translating...`
      ).catch(() => {});
    }

    // Translate
    const translated = await translate(text, translateFrom, translateTo);
    console.log(`[Vila] ${translateFrom} → ${translateTo}: "${translated.substring(0, 60)}"`);

    const fromFlag = langFlag(translateFrom);
    const toFlag = langFlag(translateTo);

    // TTS if available
    if (XI_API_KEY) {
      const voiceId = VOICES[translateTo];
      if (!voiceId || voiceId.startsWith('PLACEHOLDER')) {
        await ctx.reply(`${fromFlag} → ${toFlag} ${translated}`).catch(() => {});
        return;
      }

      const ttsFile = path.join(__dirname, `tts_${userId}_${Date.now()}.mp3`);
      try {
        await elevenLabsTTS(translated, voiceId, ttsFile);
        // Cap caption at 180 chars to stay within Telegram's limit
        const shortCaption = `${fromFlag} → ${toFlag} ${translated}`.substring(0, 180);
        await ctx.replyWithVoice(
          { source: fs.createReadStream(ttsFile) },
          { caption: shortCaption }
        );
        // If translation was truncated, send full text as follow-up
        if (translated.length > 160) {
          await ctx.reply(`${fromFlag} → ${toFlag} ${translated}`).catch(() => {});
        }
      } catch (ttsErr) {
        console.error('[Vila] TTS error:', ttsErr.message);
        await ctx.reply(`${fromFlag} → ${toFlag} ${translated}`).catch(() => {});
      } finally {
        if (fs.existsSync(ttsFile)) fs.rmSync(ttsFile);
      }
    } else {
      await ctx.reply(`${fromFlag} → ${toFlag} ${translated}`).catch(() => {});
    }
  } catch (err) {
    console.error('[Vila] Error:', err);
    ctx.reply('Translation failed. Please try again.').catch(() => {});
  } finally {
    if (oggPath) fs.rmSync(oggPath);
    if (mp3Path) fs.rmSync(mp3Path);
  }
}

// --- Voice message handler ---
bot.on('voice', (ctx) => processAudio(ctx, 'voice'));
bot.on('audio', (ctx) => processAudio(ctx, 'audio'));
bot.on('document', (ctx) => processAudio(ctx, 'document'));

// --- Text translation handler ---
bot.on('text', async (ctx) => {
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();

  if (!text || text.startsWith('/')) return;

  try {
    const { targetLang } = getUserPref(userId);
    const detectedLang = await detectLanguage(text);

    let translateFrom, translateTo;
    if (detectedLang === 'en') {
      translateFrom = 'en';
      translateTo = targetLang;
    } else {
      translateFrom = detectedLang;
      translateTo = 'en';
    }

    const translated = await translate(text, translateFrom, translateTo);
    const fromFlag = langFlag(translateFrom);
    const toFlag = langFlag(translateTo);

    if (XI_API_KEY) {
      const voiceId = VOICES[translateTo];
      if (voiceId && !voiceId.startsWith('PLACEHOLDER')) {
        const ttsFile = path.join(__dirname, `tts_text_${userId}_${Date.now()}.mp3`);
        try {
          await elevenLabsTTS(translated, voiceId, ttsFile);
          const shortCaption = `${fromFlag} → ${toFlag} ${translated}`.substring(0, 180);
          await ctx.replyWithVoice(
            { source: fs.createReadStream(ttsFile) },
            { caption: shortCaption }
          );
          if (translated.length > 160) {
            await ctx.reply(`${fromFlag} → ${toFlag} ${translated}`).catch(() => {});
          }
          fs.rmSync(ttsFile);
          return;
        } catch (ttsErr) {
          console.error('[Vila] TTS error:', ttsErr.message);
        }
      }
    }
    await ctx.reply(`${fromFlag} → ${toFlag} ${translated}`);
  } catch (err) {
    console.error('[Vila] Text error:', err.message);
    ctx.reply('Translation failed. Please try again.').catch(() => {});
  }
});

// --- Commands ---
bot.command('start', (ctx) => {
  const userId = ctx.from.id;
  const { targetLang } = getUserPref(userId);
  ctx.reply(
    '🧚 *Vila Translator*\n\n' +
    'Send me a voice note in any language — I\'ll translate it to your chosen target language.\n\n' +
    '*How it works:*\n' +
    '• Your voice → translated to your target language\n' +
    '• Non-English voice → translated to English\n\n' +
    '🎙️ Use /language to change your target language.',
    { parse_mode: 'Markdown' }
  ).catch(() => {});
});

bot.command('language', (ctx) => {
  const userId = ctx.from.id;
  const { targetLang } = getUserPref(userId);
  ctx.reply(
    '🌐 *Choose your target language*\n\n' +
    'This is the language your English voice messages will be translated into.',
    {
      parse_mode: 'Markdown',
      reply_markup: languagePicker(targetLang),
    }
  ).catch(() => {});
});

// --- Callback query handler for language picker ---
bot.on('callback_query', async (ctx) => {
  const { data } = ctx.callback;
  if (!data || !data.startsWith('lang_')) return;

  const userId = ctx.callback.from.id;
  const newLang = data.replace('lang_', '');
  const langInfo = LANGUAGES.find((l) => l.code === newLang);

  if (!langInfo) return;

  setUserPref(userId, newLang);

  const voiceId = VOICES[newLang];
  const hasVoice = voiceId && !voiceId.startsWith('PLACEHOLDER');

  let response = `${langInfo.flag} Target language set to *${langInfo.name}*`;
  if (!hasVoice) {
    response += '\n\n⚠️ TTS voice not configured yet — text translations will be sent without audio.';
  }

  await ctx.answerCbQuery(`${langInfo.name} selected`, { show_alert: false }).catch(() => {});
  await ctx.editMessageText(
    `${langInfo.flag} Target language set to *${langInfo.name}*${hasVoice ? '' : '\n\n⚠️ TTS voice pending — text only for now.'}`,
    { parse_mode: 'Markdown', reply_markup: languagePicker(newLang) }
  ).catch(() => {});
});

// --- Launch ---
bot.launch();
console.log('[Vila] Bot started (multilingual mode)');

process.on('SIGINT', () => { bot.stop('SIGINT'); process.exit(0); });
process.on('SIGTERM', () => { bot.stop('SIGTERM'); process.exit(0); });
