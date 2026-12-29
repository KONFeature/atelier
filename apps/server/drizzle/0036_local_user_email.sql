-- Local mode signed commits with an address that GitHub gives to someone else.
UPDATE `users` SET `email` = 'mock-user@localhost' WHERE `id` = '12345' AND `email` = '12345+mock-user@users.noreply.github.com';
