.PHONY: install dev start seed test bench check

install:
	npm install

dev:
	npm run dev

start:
	npm start

seed:
	npm run seed

test:
	npm test

bench:
	npm run bench

check: test
