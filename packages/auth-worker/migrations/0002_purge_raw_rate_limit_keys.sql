-- #41: rate-limit keys are now HMAC values prefixed `v2:`. Older keys hold raw email
-- and IP addresses. They are short-lived counters, so removing them only resets limits.
DELETE FROM rate_limits WHERE bucket NOT LIKE 'v2:%';
