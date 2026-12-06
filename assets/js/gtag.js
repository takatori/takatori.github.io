---
# Jekyll に Liquid を処理させるための front matter（site.google_analytics を埋め込む）
---
// Google Analytics 4 の初期化。CSP でインラインスクリプトを禁止しているので外部ファイルに置く。
window.dataLayer = window.dataLayer || [];
function gtag() {
  dataLayer.push(arguments);
}
gtag("js", new Date());
gtag("config", "{{ site.google_analytics }}");
