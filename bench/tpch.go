package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"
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
	db, err := sql.Open("duckdb", os.Args[1]+"?threads=1")
	check(err)
	defer db.Close()
	conn, err := db.Conn(ctx)
	check(err)
	defer conn.Close()
	for pass := 0; pass < 2; pass++ {
		for _, query := range os.Args[2:] {
			start := time.Now()
			rows, err := conn.QueryContext(ctx, query)
			check(err)
			count := 0
			for rows.Next() {
				count++
			}
			check(rows.Err())
			check(rows.Close())
			fmt.Println(count, time.Since(start).Nanoseconds())
		}
	}
}
