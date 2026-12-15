(() => {
  'use strict';

  const get = id => document.getElementById(id);
  const controls = document.querySelector('.voice-controls');
  if (!controls) return;

  const play = get('voice-play');
  const dictate = get('voice-dictate');
  const status = get('voice-status');
  const answer = get('answer');
  const question = get('voice-question')?.textContent;
  const synth = window.speechSynthesis;
  const synthAvailable = synth && typeof window.SpeechSynthesisUtterance === 'function';
  const Recognizer = window.SpeechRecognition || window.webkitSpeechRecognition;

  if (synthAvailable) {
    controls.hidden = false;
    play.hidden = false;
    play.addEventListener('click', () => {
      const lines = [
        'This is MIA with a live meeting request.',
        'Reason: ' + get('voice-reason').textContent,
        'Brief: ' + get('voice-brief').textContent,
        question ? 'Question: ' + question : 'Acknowledge the request, join the meeting, and confirm when you are in.',
      ];
      const message = new window.SpeechSynthesisUtterance(lines.join(' '));
      const localVoice = synth.getVoices().find(voice => voice.localService && voice.lang.startsWith('en'));
      if (localVoice) message.voice = localVoice;
      message.onend = () => {
        status.textContent = 'Voice briefing finished.';
        play.disabled = false;
        dictate.disabled = false;
      };
      message.onerror = () => {
        status.textContent = 'Playback is unavailable. You can read the briefing above.';
        play.disabled = false;
        dictate.disabled = false;
      };
      play.disabled = true;
      dictate.disabled = true;
      status.textContent = 'Playing the voice briefing…';
      synth.speak(message);
    });
  }

  if (answer && Recognizer) {
    controls.hidden = false;
    dictate.hidden = false;
    get('voice-disclosure').hidden = false;
    let recognition;
    dictate.addEventListener('click', () => {
      if (recognition) {
        recognition.stop();
        return;
      }
      const current = new Recognizer();
      current.lang = 'en-US';
      current.interimResults = false;
      let received = false;
      let failed = false;

      current.onresult = event => {
        const transcript = event.results[event.resultIndex]?.[0]?.transcript?.trim();
        if (!transcript) return;
        answer.value = transcript.slice(0, answer.maxLength);
        received = true;
        status.textContent = 'Review the transcript before sending.';
        answer.focus();
      };
      current.onerror = () => {
        failed = true;
        status.textContent = 'Speech recognition is unavailable. You can type your answer below.';
      };
      current.onend = () => {
        recognition = undefined;
        dictate.textContent = 'Speak answer';
        play.disabled = false;
        if (!received && !failed) status.textContent = 'No speech was captured. Try again or type your answer.';
      };

      try {
        current.start();
        recognition = current;
        dictate.textContent = 'Stop listening';
        play.disabled = true;
        status.textContent = 'Listening for your answer…';
      } catch {
        status.textContent = 'Speech recognition is unavailable. You can type your answer below.';
      }
    });
    window.addEventListener('pagehide', () => recognition?.abort());
  }
  window.addEventListener('pagehide', () => {
    if (synthAvailable && synth.speaking) synth.cancel();
  });
})();
