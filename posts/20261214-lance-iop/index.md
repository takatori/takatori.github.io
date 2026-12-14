---
title: "Lance の 1-2 IOP を IOTracker で数えてみた"
date: 2026-12-14
tags: [Lance, LanceDB, ベクトル検索]
description: "Lance のベクトル検索 1 回分の読み取りを IOTracker で記録し、結果の行を取る take で 1-2 IOP が守られているかを確かめた記録"
---

この記事は [情報検索・検索技術 Advent Calendar 2026](https://qiita.com/advent-calendar/2026/search) の 14 日目の記事です。

https://qiita.com/advent-calendar/2026/search

## はじめに

Lance のファイル形式はランダムアクセスを速くすることを目標の 1 つにしています。その目安としてよく紹介されるのが「1-2 IOP」です。

https://bering.hatenadiary.com/entry/2026/06/28/105546

この記事では、実際にベクトル検索を 1 回実行し、lance がどのファイルのどこを何回読んだかを記録して、結果の行を取りに行く処理で 1-2 IOP が守られているかを検証してみました。

## 1-2 IOP とは

1-2 IOP は、1 行の 1 カラムを取るのに必要な読み取りの回数です。値の幅が固定なら 1 回、可変長なら 2 回で済む、というのが Lance の主張です。

https://www.lancedb.com/blog/lance-file-2-1-smaller-and-simpler#21-were-knocking-out-the-1-2-iop-challenge-anchor

ここで数えるのは、ファイルのメタデータを読み終えたあとで値を取りに行く回数です。そのため、これを確かめるには読み取りの回数を数えるだけでは足りず、読んだのがメタデータなのか値そのものなのかを見分ける必要があります。

## IOTracker で読み取りを記録する方法

### lance の metrics では足りない理由

lance にはクエリの実行計画（plan）を実際に実行し、演算子ごとの metrics を付けて返す `Scanner::analyze_plan` があります。metrics には `iops` や `bytes_read` が含まれるので、演算子ごとの読み取り回数はこれで分かります。

ただし、次の 3 つは分かりません。

- どのファイルのどこを読んだか。metrics は合計の回数とバイト数だけです。
- plan の外の読み取り。データセットを開くときに manifest などを読む分は、どの演算子にも属さないので出てきません。
- 数え方の基準。たとえば take を行う演算子 LanceRead には `iops=10` と `requests=4` が並びますが、それぞれ何を数えた値なのかは、lance の内部の作りを知らないと説明できません。

### object store というインタフェース

lance はファイルを直接開かず、Rust の `object_store` クレートが定める共通のインタフェースを通して読みます。このインタフェースには、ローカルのディスク、S3、GCS、Azure など保存先ごとの実装が用意されています。lance の読み込み側は相手が何かを知らず、「このパスの、この範囲をくれ」とだけ頼みます。

https://docs.rs/object_store/0.14.2/object_store/trait.ObjectStore.html

S3 に置いたテーブルなら、このインタフェースへの要求 1 回が HTTP の Range リクエスト 1 回になります。費用やレイテンシに直結するのはこの回数なので、この記事ではこれを「読み取り 1 回」として数えます。

### IOTracker を差し込む

lance-io には、object store を別の object store で包む仕組み（`WrappingObjectStore`）があります。`IOTracker` はそれを使ったラッパーで、頼まれた読み取りを記録してから、中の本物の object store にそのまま渡します。

https://github.com/lance-format/lance/blob/0134628aa9d3964dabfef3479178c0eb8e0a934c/rust/lance-io/src/utils/tracking_store.rs#L36

https://docs.rs/lance-io/15.0.0/lance_io/utils/tracking_store/struct.IOTracker.html

```
lance の読み込み ──▶ IOTracker（記録して素通し）──▶ LocalFileSystem ──▶ ディスク
```

lance の読み取りはすべてこのインタフェースを通るので、lance 本体に手を入れずに全部の読み取りを記録できます。差し込むには、データセットを開くときの `ReadParams` に渡すだけです。

```rust
use lance::dataset::builder::DatasetBuilder;
use lance::dataset::ReadParams;
use lance_io::object_store::ObjectStoreParams;
use lance_io::utils::tracking_store::IOTracker;

let tracker = Arc::new(IOTracker::default());
let ds = DatasetBuilder::from_uri(uri)
    .with_read_params(ReadParams {
        store_options: Some(ObjectStoreParams {
            // IOTracker の設定はこれだけ
            object_store_wrapper: Some(tracker.clone()),
            ..Default::default()
        }),
        ..Default::default()
    })
    .load()
    .await?;
// データセットを開いたときの読み取り
let opened = tracker.incremental_stats().requests;
```

`incremental_stats()` は、前に呼んでからの記録を返し、記録を空にします。これを区切りごとに呼べば、データセットを開くときの読み取りと、検索を実行したときの読み取りを分けられます。検索は `analyze_plan` で 1 回だけ実行し、その前後で記録を区切ります。こうすると、plan の metrics と読み取りの記録が同じ実行から取れます。

記録 1 件には、メソッド、パス、バイト範囲が入ります。データセットを開いたときの最初の 3 件は次のとおりでした。

| # | メソッド | パス | 範囲 |
| --- | --- | --- | --- |
| 1 | `get_opts` | `_versions/latest_version_hint.json` | 0..13 |
| 2 | `head` | `_versions/18446744073709551611.manifest` | （大きさの確認） |
| 3 | `get_opts` | `_versions/18446744073709551611.manifest` | 0..1804 |

注意点として、記録の一覧（`IoStats.requests`）は、lance-io の `test-util` フィーチャーを有効にしたときだけ作られます。名前のとおりテスト用の機能なので、将来のバージョンで使えなくなるおそれがあります。

```toml
lance-io = { version = "=15.0.0", features = ["test-util"] }
```

### 記録を読める形にする

バイト範囲だけでは何を読んだのかが分かりません。そこで、data file のフッタとカラムメタデータを別に読み、記録の範囲が column、page、buffer のどれに当たるかを調べました。たとえば「`id` カラムの page 0 の `miniblock_data`」のように名前を付けます。この処理は IOTracker の機能ではなく、筆者が作っている Lance のビューア [yarimochi](https://github.com/takatori/yarimochi) で付け足しているものです。

https://github.com/takatori/yarimochi

また、lance はどの演算子が読んだかを記録しません。index のファイルなら index を使う演算子、data file なら LanceRead、というように、ファイルの種類から推定して割り当てています。

### 記録が信頼できるかの確認

lance の metrics と IOTracker の記録を、演算子ごとに並べました。クエリは次の節で使うベクトル検索です。

| 演算子 | lance の metrics | IOTracker の記録 |
| --- | --- | --- |
| ANNIvfPartition | 5 回、986.2 KB | 6 回、990,302 B |
| ANNSubIndex | 32 回、271.5 KB | 33 回、275,560 B |
| LanceRead | 10 回、19.36 KB | 10 回、19,362 B |

回数もバイト数もほぼ一致しています。index の演算子で 1 回ずつずれているのは、演算子への割り当てを推定しているためか、数え方の違いのためだと思いますが、確かめていません。take を行う LanceRead は完全に一致しました。

### ほかの方法との比較

ローカルのディスクなら、macOS の `fs_usage` や dtrace など OS の道具でも、ファイルの読み取りを外から見られます。ただ、OS の道具では lance の要求が OS のキャッシュや先読みと混ざり、S3 に置いたテーブルにも使えません。IOTracker は lance と保存先の境目で記録するので、ローカルでも S3 でも同じ単位で数えられるのが利点です。

## 評価実験

### データとクエリ

データは JQaRA の文書を LanceDB のテーブルにしたもので、144,372 行あります。カラムは `id`、`title`、`text`、`passage_id`、`vec`（384 次元の埋め込み）の 5 つで、`vec` には IVF_PQ の index を張っています。

https://huggingface.co/datasets/hotchpotch/JQaRA

クエリは「日本で一番高い山は？」の埋め込みで `vec` を検索し、近い 10 行の `id` を返すものです。

```
nearest(vec, text('日本で一番高い山は？'), k = 10)
```

使ったバージョンは次のとおりです。

| もの | バージョン |
| --- | --- |
| lance（Rust クレート） | 15.0.0 |
| file version | 2.2 |
| object_store（Rust クレート） | 0.14.2 |

### 読み取りの内訳

全体で 52 回、約 1.29 MB を読みました。

| 部分 | 何をするか | 回数 | バイト数 |
| --- | --- | --- | --- |
| open | manifest などを読んでデータセットを開く | 3 | 1.8 KB |
| ANNIvfPartition | 379 個の partition から近いものを選ぶ | 6 | 990 KB |
| ANNSubIndex | 選んだ 8 個の partition の中を探す | 33 | 276 KB |
| LanceRead（take） | 結果の 10 行の `id` を取る | 10 | 19.4 KB |

![yarimochi の Query 画面。左が plan の木（root が上）、右がクエリ全体で読んだファイルの一覧](./plan.png)

上の図は、筆者が作っている yarimochi の Query 画面です。左が plan の木で、箱の番号はデータが流れる順の step です。箱の中に lance の metrics と IOTracker の記録を並べ、右にクエリ全体で読んだファイルを出しています。

take が占める割合は、回数で約 19%、バイト数で約 1.5% でした。検索 1 回で読む量のほとんどは index でした。1-2 IOP が効くのは、最後に行を取りに行く take の処理だけだと言えそうです。

### カラムの保存のしかた

take の中身を見る前に、カラムの保存のしかたを確認します。Lance のファイル形式 2.1 以降では、page ごとに mini-block、full-zip、constant、blob の 4 つの方式（layout）から 1 つを選んで値を保存します。constant は page の値がすべて同じか null のとき、blob は大きなバイナリを page の外に置き、page には値の場所を示す記述子だけを入れる方式で、今回のテーブルでは使われていません。jqara.lance のカラムは次のようになっていました。

| カラム | 型 | 方式 | 圧縮 | 元の大きさ → ディスク上 |
| --- | --- | --- | --- | --- |
| `id` | Int64 | mini-block | bitpacking | 1.15 MB → 0.30 MB |
| `title` | Utf8（短い） | mini-block | FSST | 3.33 MB → 2.49 MB |
| `passage_id` | Utf8（短い） | mini-block | FSST | 1.54 MB → 1.10 MB |
| `text` | Utf8（長い） | full-zip | FSST | 83.5 MB → 56.6 MB |
| `vec` | 384 × Float32 | full-zip | なし | 221.8 MB → 221.8 MB |

mini-block は小さな値をまとめて chunk にし、chunk ごとに圧縮します。chunk の中から 1 つの値だけを取り出すことはできないので、1 行を取るときも chunk を丸ごと読みます。`miniblock_meta` というメタデータには chunk ごとに 1 語があり、chunk のバイト数と行数が入っています。これを先に読んでおけば、目的の chunk は 1 回で読めます。つまり mini-block では、読む単位は行ではなく chunk です。

full-zip は値を 1 つずつ置き、値ごとに読めるようにします。`vec` のように値の幅が固定なら、n 行目の位置は「page の先頭 + n × 1,536 B」の計算で求まるので、1 回の読み取りでちょうど 1 値分を読めます。`text` のように可変長なら、repetition index で値の位置を引いてから値を読むので、2 回になります。

### mini-block と full-zip の使い分け

2 つの方式は、圧縮の効き方と 1 回に読む量が違います。仕様のうえでは、1 行を取るときの読み取りは次のようになります。

| | 1 行を取る回数 | 1 回に読む量 | 圧縮 |
| --- | --- | --- | --- |
| 固定幅 × mini-block（`id`） | 1 | chunk 全体 | 値をまたいで効く |
| 可変長 × mini-block（`title`） | 1 | chunk 全体 | 値をまたいで効く |
| 固定幅 × full-zip（`vec`） | 1 | 1 値分 | 値ごとのものだけ |
| 可変長 × full-zip（`text`） | 2 | 位置の索引と 1 値分 | 値ごとのものだけ |

小さな値を full-zip で 1 つずつ置くと、bitpacking のように複数の値を並べて初めて効く圧縮が使えません。`id` は Int64 ですが、chunk の中で bitpacking をかけて約 1/3.9 まで小さくなっています。また、8 B だけ読んでも chunk を数 KB 読んでも、ストレージ側の費用は要求 1 回分でほとんど変わりません。そのため、小さな値は chunk にまとめて、少し多めに読む代わりに圧縮を取ります。可変長の短い文字列（`title`）も、chunk の中に長さと値の本体が一緒に入っているので、1 回で読めます。

一方で、値が大きいと chunk 1 つが大きくなりすぎて、1 行を取るために大量に読むことになります。そこで大きな値は full-zip にして、読む量を 1 値分に抑えます。`vec` は 1 値 1,536 B で、圧縮はされていませんが、1 回で 1 値分だけを読めます。

今回の記事で実際に数えたのは、`id`（固定幅 × mini-block）の take だけです。ほかの 3 つの組み合わせは仕様上の回数で、実測は次回に回します。

### take の 10 回の内訳

今回の take は `id` カラムを 10 行分取りに行きました。10 回の読み取りの内訳は次のとおりです。

| 何を読んだか | 回数 | 1 回の大きさ |
| --- | --- | --- |
| ファイルの末尾 | 1 | 4,096 B |
| `id` の column metadata | 1 | 126 B |
| `id` · page 0 · `miniblock_meta` | 1 | 564 B |
| `id` · page 0 · chunk（`miniblock_data`） | 7 | 1,808〜2,320 B、計 14,576 B |

![take の中。01 は行 ID を fragment と offset に分けたもの、02 は page の中で読んだ chunk を朱色で示したもの、03 は読んだバイト数の内訳](./take.png)

最初の 3 回はメタデータで、このファイルを初めて触ったときにだけ読むものです。値の chunk を読んだのは 7 回で、10 行を 7 回で読めていました。

一方で、量で見ると返した値は 10 行 × 8 B = 80 B なのに対し、読んだのは 19,362 B で、約 242 倍です。回数は少なくても、chunk を丸ごと読むぶん、量は返す値よりずっと多くなります。

### なぜ 10 行を 7 回で読めたか

`id` の page の `miniblock_meta`（564 B）を読むと、chunk は 141 個ありました。1 語 4 B × 141 個で、ちょうど 564 B です。最後の chunk だけが 1,012 行で、ほかの 140 個はどれも 1,024 行でした。

結果の 10 行を、ファイルの中の位置の順に並べ、入っている chunk を添えると次のようになります。

| chunk | chunk の行の範囲 | 結果の行の位置 |
| --- | --- | --- |
| 12 | 12,288〜13,311 | 12,465 |
| 18 | 18,432〜19,455 | 18,689 |
| 33 | 33,792〜34,815 | 34,670、34,723 |
| 57 | 58,368〜59,391 | 58,526、58,528 |
| 67 | 68,608〜69,631 | 69,414 |
| 105 | 107,520〜108,543 | 107,980 |
| 130 | 133,120〜134,143 | 133,307、133,325 |

3 つの chunk に結果の行が 2 つずつ入っていて、読んだ chunk は 7 個になります。この 7 個が chunk を読んだ 7 回に当たります。上の図の 02 でも、page の中で読んだ chunk の位置が 7 か所、朱色で示されています。

`id` は固定幅の値なので、期待は 1 行 1 回です。take では 1-2 IOP は守られていて、実際にはそれより少なく済んでいました。

## まとめ

IOTracker を使って、Lance のベクトル検索 1 回分の読み取りを数えてみました。結果の行を取る take では 1-2 IOP は守られていて、近い行が同じ chunk に入ることで 10 行を 7 回で読めていました。一方で、検索 1 回で読んだ量のほとんどは index で、take は回数で約 19%、バイト数で約 1.5% でした。

lance の metrics だけでは何を何回読んだかまでは分かりません。object store にラッパーを差し込むだけで、lance 本体に手を入れずに読み取りを全部記録できるのは便利だと感じました。

ただし、今回の数字には次の条件があります。

- データセットを開いた直後に 1 回だけ測った数字で、キャッシュは空でした。同じ検索を 2 回目に実行すると、メタデータや index の読み取りは減るはずです。
- ローカルのディスクでの記録です。S3 に置いたときに同じ回数になるかは確かめていません。

今後はカラムごとのエンコーディングの指定（`lance-encoding:structural-encoding`）で mini-block と full-zip を書き分け、take の回数と量がどう変わるのかを比べる予定です。

## 参考

- [yarimochi](https://github.com/takatori/yarimochi)
- [Lance / LanceDB とは何か](https://bering.hatenadiary.com/entry/2026/06/28/105546)
- [Lance File 2.1: Smaller and Simpler（1-2 IOP の節）](https://www.lancedb.com/blog/lance-file-2-1-smaller-and-simpler#21-were-knocking-out-the-1-2-iop-challenge-anchor)
- [lance-io の IOTracker（15.0.0）](https://github.com/lance-format/lance/blob/0134628aa9d3964dabfef3479178c0eb8e0a934c/rust/lance-io/src/utils/tracking_store.rs#L36)
- [lance-io の IOTracker のドキュメント（15.0.0）](https://docs.rs/lance-io/15.0.0/lance_io/utils/tracking_store/struct.IOTracker.html)
- [object_store の ObjectStore trait（0.14.2）](https://docs.rs/object_store/0.14.2/object_store/trait.ObjectStore.html)
- [JQaRA](https://huggingface.co/datasets/hotchpotch/JQaRA)
