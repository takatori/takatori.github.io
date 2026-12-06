// /posts/ のタグフィルタ。CSP でインラインスクリプトを禁止しているので外部ファイルに置く。
(function () {
  var chips = document.querySelectorAll('.tag-chip');
  var cards = document.querySelectorAll('.post-card');
  var years = document.querySelectorAll('.year-section');
  var empty = document.querySelector('.posts-empty');

  function applyFilter(tag) {
    var visibleTotal = 0;
    cards.forEach(function (card) {
      var tags = (card.getAttribute('data-tags') || '').split(' ');
      var match = tag === 'all' || tags.indexOf(tag) !== -1;
      card.hidden = !match;
      if (match) visibleTotal++;
    });
    years.forEach(function (section) {
      var anyVisible = section.querySelectorAll('.post-card:not([hidden])').length > 0;
      section.hidden = !anyVisible;
    });
    if (empty) empty.hidden = visibleTotal !== 0;
  }

  chips.forEach(function (chip) {
    chip.addEventListener('click', function () {
      chips.forEach(function (c) { c.classList.remove('is-active'); });
      chip.classList.add('is-active');
      applyFilter(chip.getAttribute('data-tag'));
    });
  });
})();
