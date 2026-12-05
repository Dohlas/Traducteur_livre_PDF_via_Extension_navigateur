chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['settings'], (result) => {
    if (!result.settings) {
      chrome.storage.local.set({
        settings: {
          engine: 'auto',
          sourceLang: 'en',
          targetLang: 'fr',
          geminiApiKey: '',
          viewMode: 'split',
          theme: 'light',
          fontSize: 16,
          autoTranslate: true
        }
      });
    }
  });
});
