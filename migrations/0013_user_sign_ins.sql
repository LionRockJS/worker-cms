-- Store the most recent sign-in per account for access review.
CREATE TABLE IF NOT EXISTS user_sign_ins(
    user_id INTEGER PRIMARY KEY,
    last_sign_in_at DATETIME NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
