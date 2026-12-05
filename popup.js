document.addEventListener('DOMContentLoaded', async () => {
  const pdfDetectedCard = document.getElementById('pdf-detected-card');
  const btnOpenCurrent = document.getElementById('btn-open-current');
  const btnOpenReader = document.getElementById('btn-open-reader');
  const engineBadge = document.getElementById('engine-badge');
  const fileTip = document.getElementById('file-tip');

  // Show current translation engine
  chrome.storage.local.get(['settings'], (res) => {
    const engine = res.settings?.engine || 'auto';
    if (engine === 'gemini') {
      engineBadge.textContent = 'Moteur : Gemini API';
    } else {
      engineBadge.textContent = 'Moteur : Auto (Gratuit)';
    }
  });

  // Check if active tab is a PDF
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || '';
  const isPdf = /\.pdf(\?|#|$)/i.test(url) || url.startsWith('file://') && url.toLowerCase().includes('.pdf');

  if (isPdf) {
    pdfDetectedCard.classList.remove('hidden');
    if (url.startsWith('file://')) {
      fileTip.classList.remove('hidden');
    }
    btnOpenCurrent.addEventListener('click', () => {
      const viewerUrl = chrome.runtime.getURL(`viewer.html?file=${encodeURIComponent(url)}`);
      chrome.tabs.create({ url: viewerUrl });
      window.close();
    });
  }

  btnOpenReader.addEventListener('click', () => {
    const viewerUrl = chrome.runtime.getURL('viewer.html');
    chrome.tabs.create({ url: viewerUrl });
    window.close();
  });
});
