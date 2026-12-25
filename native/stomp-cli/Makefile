CC := gcc
CFLAGS := -std=c11 -O2 -Wall -Wextra -Werror -Wpedantic -Wshadow
LDFLAGS := -pthread -ldl -lm

.PHONY: all clean test

all: stomp-cli

stomp-cli: stomp_cli.c
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS)

test: stomp-cli
	python3 test_cli.py

clean:
	rm -f stomp-cli
