CC       := gcc
CXX      := g++
CFLAGS   := -std=c11 -D_GNU_SOURCE -Wall -Wextra -O2 -I.
CXXFLAGS := -std=c++17 -Wall -Wextra -O2 -I. -I/usr/include/node
LDFLAGS  := -Wl,-rpath,/usr/lib/x86_64-linux-gnu
LDLIBS   := -lnode -lcurl -lcrypto -lz -lpthread

TARGET   := stomp-remote-worker
OBJS     := rw_fetch.o rw_v8.o rw_server.o

.PHONY: all clean

all: $(TARGET)

$(TARGET): $(OBJS)
	$(CXX) $(LDFLAGS) -o $@ $(OBJS) $(LDLIBS)

rw_fetch.o: rw_fetch.c rw_fetch.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_server.o: rw_server.c rw_fetch.h rw_v8.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_v8.o: rw_v8.cpp rw_v8.h rw_fetch.h
	$(CXX) $(CXXFLAGS) -c -o $@ $<

clean:
	rm -f $(OBJS) $(TARGET)
