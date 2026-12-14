// リンクカードはビルド時に HTML として生成している（_includes/render-link-cards.html）。
// このスクリプトは、OGP 画像が読めないとき（期限切れ・削除など）に、
// 壊れた画像を出さずに画像枠ごと消すだけを担当する。外部のデータは扱わない。
(function () {
  document.querySelectorAll(".link-card-image img").forEach(function (img) {
    var removeFrame = function () {
      img.closest(".link-card-image").remove();
    };
    // defer で読み込むため、実行前に読み込みが失敗している場合もある
    if (img.complete && img.naturalWidth === 0) {
      removeFrame();
    } else {
      img.addEventListener("error", removeFrame);
    }
  });
})();
