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
const VOICES = {
  en: 'EXAVITQu4vr4xnSDxMaL',  // Bella — female, for English output
  me: 'VR6AewLTigWG4xSOukaG',  // Arnold — male, for Montenegrin output
};
const TTS_MODEL = 'eleven_multilingual_v2';

// Download helper (supports both http and https)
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
    voice_settings: {
      stability: 0.5,
      similarity_boost: 0.75,
    },
  });

  const url = new URL(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.elevenlabs.io',
      path: `/v1/text-to-speech/${voiceId}`,
      method: 'POST',
      headers: {
        'xi-api-key': XI_API_KEY,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
      },
    }, (res) => {
      if (res.statusCode !== 200) {
        let body = '';
        res.on('data', (chunk) => body += chunk);
        res.on('end', () => reject(new Error(`ElevenLabs ${res.statusCode}: ${body}`)));
        return;
      }
      const file = fs.createWriteStream(filename);
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(filename); });
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

// Detect if text appears to be Montenegrin (or related Slavic latin-script languages)
// Montenegrin uses: č, ć, ž, š, đ
function looksLikeMontenegrin(text) {
  const meChars = /[čćžšđČĆŽŠĐ]/;
  return meChars.test(text);
}

bot.on('voice', async (ctx) => {
  const userId = ctx.from.id;
  const voiceFile = ctx.message.voice;
  const fileSize = voiceFile.file_size;

  if (fileSize > 15 * 1024 * 1024) {
    return ctx.reply('Voice message is too large. Please send a shorter one.');
  }

  await ctx.reply('🎙️ Transcribing...');

  let oggPath, mp3Path;
  try {
    // Download voice file with timeout
    let fileLink;
    try {
      fileLink = await ctx.telegram.getFileLink(voiceFile.file_id);
      console.log(`[Vila] File URL: ${fileLink}`);
    } catch (linkErr) {
      console.error('[Vila] getFileLink error:', linkErr.message);
      return ctx.reply('Failed to get voice file. Please try again.').catch(() => {});
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await fetch(fileLink, { signal: controller.signal });
    } catch (fetchErr) {
      clearTimeout(timeout);
      console.error('[Vila] fetch error:', fetchErr.message);
      return ctx.reply('Failed to download voice. Please try again.').catch(() => {});
    }
    clearTimeout(timeout);
    if (!response.ok) {
      console.error(`[Vila] fetch not OK: ${response.status} for ${fileLink}`);
      return ctx.reply('Failed to download voice. Please try again.').catch(() => {});
    }
    const arrayBuffer = await response.arrayBuffer();
    const oggBuffer = Buffer.from(arrayBuffer);

    oggPath = path.join(__dirname, `temp_${userId}_${Date.now()}.ogg`);
    mp3Path = path.join(__dirname, `temp_${userId}_${Date.now()}.mp3`);
    fs.writeFileSync(oggPath, oggBuffer);

    // Convert OGG → MP3 for Whisper
    await new Promise((resolve, reject) => {
      require('child_process').exec(
        `ffmpeg -y -i "${oggPath}" -acodec libmp3lame -q:a 2 "${mp3Path}"`,
        (err) => err ? reject(err) : resolve()
      );
    });

    // Transcribe
    const whisperStart = Date.now();
    const transcript = await openai.audio.transcriptions.create({
      file: fs.createReadStream(mp3Path),
      model: 'gpt-4o-mini-transcribe',
    });
    console.log(`[Vila] Whisper: ${Date.now() - whisperStart}ms | user=${userId} | text="${transcript.text.substring(0,30)}"`);
    const text = transcript.text.trim();

    if (!text) {
      return ctx.reply('Could not understand the audio. Please try again.');
    }

    console.log(`[Vila] "${text.substring(0, 80)}"`);

    // Step 1: Detect language with a clear, focused prompt
    const detectStart = Date.now();
    const detectCompletion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: 'Is this text in English or in Montenegrin/Serbian/Croatian/Bosnian? Reply with ONLY the word "en" if it is English. Reply with ONLY the word "me" if it is Montenegrin, Serbian, Croatian, or Bosnian. Do not explain. Just reply with one word.'
        },
        { role: 'user', content: text }
      ],
      max_tokens: 10,
      temperature: 0,
    });
    const rawDetected = detectCompletion.choices[0].message.content.trim().toLowerCase();
    const detectedLang = rawDetected.startsWith('me') ? 'me' : 'en';
    console.log(`[Vila] Detect: ${Date.now() - detectStart}ms | raw="${rawDetected}" | ${detectedLang}`);

    // Step 2: Translate to the other language
    const translateStart = Date.now();
    const targetLang = detectedLang === 'en' ? 'me' : 'en';
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: `You are a professional translator. Translate accurately and naturally. Keep the same tone (casual → casual, formal → formal). Output ONLY the translation, nothing else.`
        },
        { role: 'user', content: detectedLang === 'en' ? `Translate to Montenegrin: ${text}` : `Translate to English: ${text}` }
      ],
      max_tokens: 1024,
      temperature: 0.3,
    });
    const translated = completion.choices[0].message.content.trim();
    console.log(`[Vila] Translate: ${Date.now() - translateStart}ms | ${detectedLang}→${targetLang}`);

    const flag = detectedLang === 'me' ? '🇬🇧' : '🇲🇪';

    // Generate TTS if ElevenLabs key is available
    if (XI_API_KEY) {
      const ttsStart = Date.now();
      const voiceId = VOICES[targetLang];
      const ttsFile = path.join(__dirname, `tts_${userId}_${Date.now()}.mp3`);

      try {
        await elevenLabsTTS(translated, voiceId, ttsFile);
        console.log(`[Vila] TTS: ${Date.now() - ttsStart}ms`);
        await ctx.replyWithVoice(
          { source: fs.createReadStream(ttsFile) },
          { caption: `${flag} ${translated}` }
        );
      } catch (ttsErr) {
        console.error('[Vila] TTS error:', ttsErr.message);
        await ctx.reply(`${flag} ${translated}`);
      } finally {
        if (fs.existsSync(ttsFile)) fs.rmSync(ttsFile);
      }
    } else {
      await ctx.reply(`${flag} ${translated}`);
    }

  } catch (err) {
    console.error('[Vila] Error:', err);
    ctx.reply('Translation failed. Please try again.').catch(() => {});
  } finally {
    if (oggPath) fs.rmSync(oggPath);
    if (mp3Path) fs.rmSync(mp3Path);
  }
});

// Text translation handler
bot.on('text', async (ctx) => {
  const userId = ctx.from.id;
  const text = ctx.message.text.trim();

  if (!text || text.startsWith('/')) return; // ignore commands

  try {
    // Step 1: Detect language
    const detectCompletion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Is this text English or Montenegrin/Serbian/Croatian/Bosnian? Reply with ONLY "en" if English, "me" if Slavic. No explanation.' },
        { role: 'user', content: text }
      ],
      max_tokens: 10,
      temperature: 0,
    });
    const rawDetected = detectCompletion.choices[0].message.content.trim().toLowerCase();
    const detectedLang = rawDetected.startsWith('me') ? 'me' : 'en';
    const targetLang = detectedLang === 'en' ? 'me' : 'en';

    // Step 2: Translate
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'You are a professional translator. Output ONLY the translation, nothing else.' },
        { role: 'user', content: detectedLang === 'en' ? `Translate to Montenegrin: ${text}` : `Translate to English: ${text}` }
      ],
      max_tokens: 1024,
      temperature: 0.3,
    });
    const translated = completion.choices[0].message.content.trim();
    const flag = detectedLang === 'me' ? '🇬🇧' : '🇲🇪';
    await ctx.reply(`${flag} ${translated}`);
  } catch (err) {
    console.error('[Vila] Text error:', err.message);
    ctx.reply('Translation failed. Please try again.').catch(() => {});
  }
});

bot.command('start', (ctx) => {
  ctx.reply(
    '🧚 Vila\n\n' +
    'Send me a voice note in English or Montenegrin and I\'ll translate it to the other language.\n\n' +
    '🎙️ English → Montenegrin (male voice)\n' +
    '🎙️ Montenegrin → English (female voice)'
  );
});

bot.launch();
console.log('[Vila] Bot started');

process.on('SIGINT', () => { bot.stop('SIGINT'); process.exit(0); });
process.on('SIGTERM', () => { bot.stop('SIGTERM'); process.exit(0); });
