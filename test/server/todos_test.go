package server_test

import (
	"encoding/json"
	"os"
	"os/exec"
	"server/app"
	"testing"
)

func TestPersonalTodos(t *testing.T) {
	_, base, client := screenStartServer(t)
	admin := screenLogin(t, client, base, "admin", screenAdminPassword)
	httpJSON(t, client, "POST", base+"/api/v1/users", admin.AccessToken, map[string]any{"username": "todouser", "password": testAdminPassword, "roleIds": []string{"role:user"}}, 200)
	member := screenLogin(t, client, base, "todouser", testAdminPassword)
	url := base + "/api/v1/collaboration/todos"
	read := func(token string) app.TodoBoard {
		var b app.TodoBoard
		if err := json.Unmarshal(httpJSON(t, client, "GET", url+"?ownerId="+member.User.ID, token, nil, 200).Data, &b); err != nil {
			t.Fatal(err)
		}
		return b
	}
	board := app.TodoBoard{Lists: []app.TodoList{{ID: "list1", Name: "私有"}}, Tasks: []app.PersonalTask{{ID: "t1", List: "list1", Title: "我的待办", Due: "2026-12-16 14:00", Repeat: "week", Remind: true, File: "test.txt", Steps: []app.TodoStep{{ID: "s", Title: "步骤"}}}}}
	req := map[string]any{"board": board, "ownerId": admin.User.ID, "uploadId": "t1", "data": "YWJj"}
	httpJSON(t, client, "POST", url, member.AccessToken, req, 200)
	httpJSON(t, client, "POST", url, member.AccessToken, req, 409)
	if b := read(admin.AccessToken); b.Version != 0 || len(b.Tasks) != 0 || len(b.Lists) != 0 {
		t.Fatal("administrator can see member tasks")
	}
	file := url + "/download?id=t1"
	httpJSON(t, client, "GET", file, admin.AccessToken, nil, 404)
	httpJSON(t, client, "GET", file, member.AccessToken, nil, 200)
	httpJSON(t, client, "POST", url, admin.AccessToken, map[string]any{"board": board}, 400)
	board = read(member.AccessToken)
	if board.Version != 1 || len(board.Tasks) != 1 || board.Tasks[0].Steps[0].Title != "步骤" {
		t.Fatal(board)
	}
	board.Tasks[0].Due = "2026-02-31 00:00"
	httpJSON(t, client, "POST", url, member.AccessToken, map[string]any{"board": board}, 400)
	board.Tasks = []app.PersonalTask{}
	httpJSON(t, client, "POST", url, member.AccessToken, map[string]any{"board": board}, 200)
	httpJSON(t, client, "GET", file, member.AccessToken, nil, 404)
	if len(read(member.AccessToken).Tasks) != 0 {
		t.Fatal("delete failed")
	}
}

func TestTodoDesktop(t *testing.T) {
	if os.Getenv("RIGHTDATA_CLIENT_URL") == "" {
		t.Skip("start a local Vite test server to run UI integration")
	}
	_, base, client := screenStartServer(t)
	user := screenLogin(t, client, base, "admin", screenAdminPassword)
	cmd := exec.Command("node", "node_modules/@playwright/test/cli.js", "test", "--config", "../test/client/playwright.config.mjs", "todos-ui", "--reporter=list", "--output", "../test/results/todo-ui")
	cmd.Dir = "../../client"
	cmd.Env = append(os.Environ(), "TODO_TEST_URL="+base, "TODO_TEST_TOKEN="+user.AccessToken)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
}
