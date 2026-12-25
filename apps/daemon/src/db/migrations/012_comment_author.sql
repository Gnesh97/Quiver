-- Who wrote a fetched review comment, and what they are to the repository.
ALTER TABLE diff_comments ADD COLUMN author TEXT;
ALTER TABLE diff_comments ADD COLUMN author_association TEXT;
