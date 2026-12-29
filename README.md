# 積雪マップ

積雪計のある全国の気象庁アメダス地点の積雪の深さと24時間降雪量を、地点の値と等高線で表す地図です。

- ブラウザが気象庁のデータを直接読みます。サーバーもビルドも外部ライブラリも不要です。
- 値が更新されるのは毎正時です。ページは10分ごとに確認します。
- 等高線は地点間を補間した推定です。標高は考慮していません。

## 手元で動かす

```
python3 -m http.server 8000
```

## ファイル

| ファイル | 内容 |
|---|---|
| `index.html` / `app.js` | 画面と処理 |
| `stations.json` | 積雪計のある地点(番号、名前、都道府県、緯度、経度) |
| `japan.json` | 海岸線と都道府県界(TopoJSON) |

## 目印の駅

`app.js` の `SPOTS` に駅名、緯度、経度を書くと、地図と一覧に目印が出ます。値は最寄りの観測点のものです。

## 出典

- 気象庁 [アメダス](https://www.jma.go.jp/bosai/amedas/)のデータを加工して作成
- 国土地理院「地球地図日本」を加工して作成([jpn-atlas](https://www.npmjs.com/package/jpn-atlas) 経由、BSD-3-Clause)
- 駅の座標は [station_database](https://github.com/Seo-4d696b75/station_database) を参照
