// Match the two lookup paths in workloads.blood on a single database connection.
package main

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	_ "github.com/duckdb/duckdb-go/v2"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	ctx := context.Background()
	db, err := sql.Open("duckdb", "?threads=1")
	check(err)
	defer db.Close()
	conn, err := db.Conn(ctx)
	check(err)
	defer conn.Close()
	for _, command := range []string{
		"CREATE TABLE catalog(id BIGINT PRIMARY KEY, price BIGINT)",
		"INSERT INTO catalog SELECT i, i * 7 + 9 FROM range(8192) t(i)",
	} {
		_, err = conn.ExecContext(ctx, command)
		check(err)
	}
	const query = "SELECT price FROM catalog WHERE id = ?"
	shared, err := conn.PrepareContext(ctx, query)
	check(err)
	defer shared.Close()
	var samples [24][2]time.Duration
	for round := 0; round < 27; round++ {
		for pass := 0; pass < 2; pass++ {
			path := (round + pass) % 2
			start := time.Now()
			for i := int64(0); i < 64; i++ {
				key := (127*i + 61) % 8192
				stmt := shared
				if path == 1 {
					stmt, err = conn.PrepareContext(ctx, query)
					check(err)
				}
				var price int64
				check(stmt.QueryRowContext(ctx, key).Scan(&price))
				if path == 1 {
					check(stmt.Close())
				}
				if price != key*7+9 {
					panic("wrong price")
				}
			}
			elapsed := time.Since(start)
			if round >= 3 {
				samples[round-3][path] = elapsed
			}
		}
	}
	for _, v := range samples {
		fmt.Println("reuse", v[0].Nanoseconds())
		fmt.Println("prepare", v[1].Nanoseconds())
	}
}
