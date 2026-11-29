Lucy’s Trading Bot — выгрузка CAB / REAL

Область данных
- Только production PostgreSQL и только SELECT.
- Счёт: owner-real; source=cab; env=real.
- received_at >= 2026-11-01 00:00:00 UTC.
- Таблицы приложения, исходный код, настройки, секреты и база не изменялись.

Содержимое production/
- ex_trades.json — 662 строки ex_trades с сигналом, паттерном, временем, ценой и количеством входа, текущими/итоговыми полями, маржой, закрытием и PnL.
- ex_events-01.json и ex_events-02.json — все 4 432 события этих позиций, включая stop_moved, close/closed, margin_added, command, command_failed, command_replayed и source_position_review. Разделено на части только для удобной загрузки.
- cab-signals-01.json и cab-signals-02.json — исходные строки ex_inbox kind=signal, включая исходный JSON body.
- cab-commands-01.json и cab-commands-02.json — все 2 019 входящих command строк, с исходным body и событиями, у которых detail.commandId точно совпал с commandId команды.
- telegram-outbox-by-trade.json — 403 сообщения outbox, совпавшие с CAB, символом, меткой BingX REAL и временным окном позиции. У ex_tg_outbox нет trade_id/commandId, поэтому это подборка по символу и времени, а не гарантированное точное соответствие «команда → сообщение».

Ограничения данных
- В выбранных ex_events нет событий partial_close_sent и margin_released. Таблица ex_trades хранит итоговый exit_price, но не отдельные цены исполнения каждой частичной заявки.
- Команда с долей частичного закрытия может присутствовать в исходном body, а событие close_sent содержит запрошенное количество; фактическую цену частичного исполнения в этой схеме определить нельзя. Вспомогательный журнал btb_live_fills не содержит совпадений по client_order_id этих позиций. К BingX не обращались.
- Поэтому архив содержит только то, что фактически сохранено в production DB; отсутствующие цены/события не восстановлены и не выдуманы.
- В таблице ex_events обнаружено 3 209 reconcile_error событий; они включены в исходные JSON без фильтра.

Содержимое source/
Копии исходных файлов проекта «как есть» на момент выгрузки. Включены и bullet-bot файлы с логикой exitRules, и executor файлы с приёмом CAB-команд, обработкой cancel_entry/position_review и журналом сделок.
Файл source/source-files.txt перечисляет включённые пути.
