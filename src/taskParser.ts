import { App } from "obsidian";
import Todoistian from "../main";
import TaskObject, { LineArguments, LocalTask } from "./interfaces";

const DUE_DATE_PATTERN = "🗓️|📅|📆|🗓";

// Matches bullet markers (- or *) and numbered list markers (1. 2. etc.)
const LIST_MARKER = `(?:-|\\*|\\d+\\.)`;

function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTodoistTagRegex(tag: string): RegExp {
	return new RegExp(
		`^[\\s]*${LIST_MARKER} \\[[x ]\\] [\\s\\S]*${escapeRegex(tag)}[\\s\\S]*$`,
		"i",
	);
}

const REGEX = {
	TODOIST_ID: /\[todoist_id::\s*\w+\]/,
	TODOIST_ID_NUM: /\[todoist_id::\s*(.*?)\]/,
	TODOIST_LINK: /\[link\]\(.*?\)/,
	DUE_DATE_WITH_EMOJ: new RegExp(
		`(${DUE_DATE_PATTERN})\\s?\\d{4}-\\d{2}-\\d{2}`,
	),
	DUE_DATE: new RegExp(`(?:${DUE_DATE_PATTERN})\\s?(\\d{4}-\\d{2}-\\d{2})`),
	PROJECT_NAME: /\[project::\s*(.*?)\]/,
	TASK_CONTENT: {
		REMOVE_PRIORITY: /\s!!([1-4])\s/,
		REMOVE_TAGS: /(^|\s)(#[a-zA-Z\d\u4e00-\u9fa5-]+)/g,
		REMOVE_SPACE: /^\s+|\s+$/g,
		REMOVE_DATE: new RegExp(
			`(${DUE_DATE_PATTERN})\\s?\\d{4}-\\d{2}-\\d{2}`,
		),
		REMOVE_INLINE_METADATA: /%%\[\w+::\s*\w+\]%%/,
		REMOVE_CHECKBOX: new RegExp(`^${LIST_MARKER}\\s+\\[(x|X| )\\]\\s`),
		REMOVE_CHECKBOX_WITH_INDENTATION: new RegExp(`^([ \\t]*)?${LIST_MARKER}\\s+\\[(x|X| )\\]\\s`),
		REMOVE_TODOIST_LINK: /\[link\]\(.*?\)/,
	},
	DUE_STRING: /due::([^\s#\[]+(?:\s+[^\s#\[]+)*?)(?=\s+#|\s+\[|\s*$)/,
	REMOVE_DUE_STRING: /due::([^\s#\[]+(?:\s+[^\s#\[]+)*?)(?=\s+#|\s+\[|\s*$)/,
	ALL_TAGS: /#[\w\u4e00-\u9fa5-]+/g,
	TASK_CHECKBOX_CHECKED: new RegExp(`${LIST_MARKER} \\[(x|X)\\] `),
	TASK_INDENTATION: new RegExp(`^(\\s{2,}|\\t)${LIST_MARKER}\\s+\\[(x|X| )\\]`),
	TAB_INDENTATION: /^(\t+)/,
	TASK_PRIORITY: /\s!!([1-4])\s/,
	BLANK_LINE: /^\s*$/,
	TODOIST_EVENT_DATE: /(\d{4})-(\d{2})-(\d{2})/,
};

export class TaskParser {
	app: App;
	plugin: Todoistian;

	constructor(app: App, plugin: Todoistian) {
		//super(app,settings);
		this.app = app;
		this.plugin = plugin;
	}

	convertLineToTask(args: LineArguments): TaskObject {
		/**
		 * Convert a line from the note to a TaskObject.
		 */

		console.debug(`Line to parse: ${args.lineContent}`);

		// Clean out text
		const cleanedText = this.removeTaskIndentation(args.lineContent);

		const dueString = this.getDueStringFromLineText(cleanedText);
		const task: TaskObject = {
			hasParent: false,
			parentId: null,
			content: this.getTaskContentFromLineText(cleanedText),
			dueDate: dueString ? null : this.getDueDateFromLineText(cleanedText),
			dueString: dueString ?? undefined,
			labels: this.getAllTagsFromLineText(cleanedText),
			priority: this.getTaskPriority(cleanedText),
			isCompleted: this.isTaskCheckboxChecked(cleanedText),
			todoistId: this.extractTodoistIdFromText(cleanedText),
		};

		// Remap labels to match existing Todoist label casing
		if (this.plugin.settings.caseInsensitiveTagMatching && task.labels) {
			task.labels = task.labels.map((label) =>
				this.plugin.cacheOperation.resolveExistingLabelName(label, true),
			);
		}

		// Config
		const project = this.plugin.cacheOperation.getProjectForFile(
			args.filePath,
		);
		task.projectId = project.projectId;

		if (args.filePath != "") {
			const url = encodeURI(
				`obsidian://open?vault=${this.app.vault.getName()}&file=${
					args.filePath
				}`,
			);
			task.description = `[${args.filePath}](${url})`;
		}

		/**
		 * Line is indented, need to find parent task:
		 * 1. check previous lines until find a line with less indentation
		 * 2. if the line has todoist id, then get parent id and parent task object from cache
		 */
		if (this.isIndentedTask(args.lineContent)) {
			const lines = args.fileContent.split("\n") ?? [];

			// Check each line, in reverse, until a line with less indentation or reach the top of the file
			for (let i = args.lineNumber - 1; i >= 0; i--) {
				const line = lines[i];

				// Break if the line is blank, no possible parent task above
				if (this.isLineBlank(line)) {
					break;
				}

				// Same or higher indentation, continue searching
				if (
					this.getIndentation(line) >=
					this.getIndentation(args.lineContent)
				) {
					continue;
				}

				// Lower indentation found, check if it has todoist id
				if (
					this.getIndentation(line) <
					this.getIndentation(args.lineContent)
				) {
					if (this.hasTodoistId(line)) {
						task.parentId = this.extractTodoistIdFromText(line);
						task.hasParent = true;
						console.debug(
							`Found parent task with id ${task.parentId} for task ${task.content}`,
						);
						break;
					} else {
						break;
					}
				}
			}
		}
		if (task.hasParent && task.parentId) {
			// Remap the task project to parent one.
			const parentTask = this.plugin.cacheOperation?.loadTaskByID(
				task.parentId,
			);
			if (parentTask) {
				task.projectId = parentTask.projectId;
			}
		} else {
			// Check if any of the tags in the task content matches a project in the cache, if so, assign the project id to the task.
			for (const label of task.labels ?? []) {
				const labelName = label.replace(/#/g, "");
				const project =
					this.plugin.cacheOperation?.getProjectIdByNameFromCache(
						labelName,
						this.plugin.settings.caseInsensitiveTagMatching,
					);
				if (project) {
					task.projectId = project;
					break;
				}
			}
		}
		return task;
	}

	/**
	 * Check whether the todoist tag is present in line
	 *
	 * @param text string
	 * @returns boolean
	 */
	hasTodoistTag(text: string): boolean {
		return buildTodoistTagRegex(this.plugin.settings.todoistTag).test(text);
	}

	hasTodoistId(text: string): boolean {
		return REGEX.TODOIST_ID.test(text);
	}

	hasDueDate(text: string): boolean {
		return REGEX.DUE_DATE_WITH_EMOJ.test(text);
	}

	getDueDateFromLineText(text: string): string | null {
		return text.match(REGEX.DUE_DATE)?.[1] ?? null;
	}

	getDueStringFromLineText(text: string): string | null {
		return text.match(REGEX.DUE_STRING)?.[1]?.trim() ?? null;
	}

	getProjectNameFromLineText(text: string): string | null {
		return text.match(REGEX.PROJECT_NAME)?.[1] ?? null;
	}

	extractTodoistIdFromText(text: string): string {
		return text.match(REGEX.TODOIST_ID_NUM)?.[1] ?? "";
	}

	getTaskContentFromLineText(lineText: string) {
		const TaskContent = lineText
			.replace(REGEX.TASK_CONTENT.REMOVE_INLINE_METADATA, "")
			.replace(REGEX.TASK_CONTENT.REMOVE_TODOIST_LINK, "")
			.replace(REGEX.TASK_CONTENT.REMOVE_PRIORITY, " ") //priority 前后必须都有空格，
			.replace(REGEX.TASK_CONTENT.REMOVE_TAGS, "")
			.replace(REGEX.TASK_CONTENT.REMOVE_DATE, "")
			.replace(REGEX.REMOVE_DUE_STRING, "")
			.replace(REGEX.TASK_CONTENT.REMOVE_CHECKBOX, "")
			.replace(REGEX.TASK_CONTENT.REMOVE_CHECKBOX_WITH_INDENTATION, "")
			.replace(REGEX.TASK_CONTENT.REMOVE_SPACE, "");
		return TaskContent;
	}

	getAllTagsFromLineText(lineText: string): string[] {
		let tags = lineText.match(REGEX.ALL_TAGS);

		if (tags) {
			// Remove '#' from each tag
			return tags.map((tag) => tag.replace("#", ""));
		}
		return [];
	}

	isNewTask(lineText: string): boolean {
		return this.hasTodoistTag(lineText) && !this.hasTodoistId(lineText);
	}

	isTaskCheckboxChecked(lineText: string): boolean {
		return REGEX.TASK_CHECKBOX_CHECKED.test(lineText);
	}

	//task content compare
	taskContentCompare(lineTask: TaskObject, todoistTask: LocalTask): boolean {
		const lineTaskContent = lineTask.content;
		//console.log(dataviewTaskContent)

		const todoistTaskContent = todoistTask.content;
		//console.log(todoistTask.content)

		//content 是否修改
		const contentModified = lineTaskContent === todoistTaskContent;
		return contentModified;
	}

	//tag compare
	taskTagCompare(lineTask: TaskObject, todoistTask: LocalTask): boolean {
		const lineTaskTags = lineTask.labels;
        //console.log(dataviewTaskTags)
  
        const todoistTaskTags = todoistTask.labels;
        //console.log(todoistTaskTags)

        //content 是否修改
		if (lineTaskTags.length !== todoistTaskTags.length) return false;

		const sortedLine = [...lineTaskTags].sort();
		const sortedTodoist = [...todoistTaskTags].sort();

		if (this.plugin.settings.caseInsensitiveTagMatching) {
			return sortedLine.every(
				(val, index) => val.toLowerCase() === sortedTodoist[index].toLowerCase(),
			);
		}
		return sortedLine.every(
			(val, index) => val === sortedTodoist[index],
		);
	}

	//task status compare
	taskStatusCompare(lineTask: TaskObject, todoistTask: LocalTask): boolean {
		//status 是否修改
		const statusModified = lineTask.isCompleted === todoistTask.isCompleted;
		//console.log(lineTask)
		//console.log(todoistTask)
		return statusModified;
	}

	//task due date compare
	compareTaskDueDate(lineTask: TaskObject, todoistTask: LocalTask): boolean {
		const lineTaskDue = lineTask.dueDate;
		const todoistTaskDue = todoistTask.due ?? "";
		//console.log(dataviewTaskDue)
		//console.log(todoistTaskDue)
		if (lineTaskDue === "" && todoistTaskDue === "") {
			//console.log('没有due date')
			return true;
		}

		if ((lineTaskDue || todoistTaskDue) === "") {
			return false;
		}

		const oldDueDateUTCString =
			this.localDateStringToUTCDateString(lineTaskDue);
		if (oldDueDateUTCString === todoistTaskDue.date) {
			return true;
		} else if (
			lineTaskDue.toString() === "Invalid Date" ||
			(typeof todoistTaskDue === "string"
				? todoistTaskDue
				: todoistTaskDue.date ?? ""
			).toString() === "Invalid Date"
		) {
			console.warn("invalid date");
			return false;
		} else {
			//console.log(lineTaskDue);
			//console.log(todoistTaskDue.date)
			return false;
		}
	}

	//task project id compare
	taskProjectCompare(lineTask: TaskObject, todoistTask: LocalTask): boolean {
		return lineTask.projectId === todoistTask.projectId;
	}

	isIndentedTask(text: string): boolean {
		return REGEX.TASK_INDENTATION.test(text);
	}

	getIndentation(lineText: string): number {
		const match = REGEX.TAB_INDENTATION.exec(lineText);
		return match ? match[1].length : 0;
	}

	getTaskPriority(lineText: string): number {
		const match = REGEX.TASK_PRIORITY.exec(lineText);
		return match ? Number(match[1]) : 1;
	}

	removeTaskIndentation(text: string): string {
		const regex = /^([ \t]*)?- \[(x| )\] /;
		return text.replace(regex, "- [$2] ");
	}

	isLineBlank(lineText: string): boolean {
		return REGEX.BLANK_LINE.test(lineText);
	}

	//在linetext中插入日期
	insertDueDateBeforeTodoist(text: string, dueDate: string): string {
		const tag = escapeRegex(this.plugin.settings.todoistTag);
		const tagRegex = new RegExp(`(${tag})`);
		if (tagRegex.test(text)) {
			return text.replace(tagRegex, `📅 ${dueDate} $1`);
		}
		// No tag present (removeTagAfterSync mode) - insert before link or ID metadata
		const linkRegex = /(\[link\]\(.*?\))/;
		if (linkRegex.test(text)) {
			return text.replace(linkRegex, `📅 ${dueDate} $1`);
		}
		return text.replace(/(%%\[todoist_id::)/, `📅 ${dueDate} $1`);
	}

	ISOStringToLocalDateString(utcTimeString: string) {
		try {
			if (utcTimeString === null) {
				return null;
			}
			let utcDateString = utcTimeString;
			let dateObj = new Date(utcDateString); // 将UTC格式字符串转换为Date对象
			let year = dateObj.getFullYear();
			let month = (dateObj.getMonth() + 1).toString().padStart(2, "0");
			let date = dateObj.getDate().toString().padStart(2, "0");
			let localDateString = `${year}-${month}-${date}`;
			return localDateString;
		} catch (error) {
			console.error(
				`Error extracting date from string '${utcTimeString}': ${error}`,
			);
			return null;
		}
	}

	ISOStringToLocalDatetimeString(utcTimeString: string) {
		try {
			if (utcTimeString === null) {
				return null;
			}
			let utcDateString = utcTimeString;
			let dateObj = new Date(utcDateString); // 将UTC格式字符串转换为Date对象
			let result = dateObj.toString();
			return result;
		} catch (error) {
			console.error(
				`Error extracting date from string '${utcTimeString}': ${error}`,
			);
			return null;
		}
	}

	//convert date from obsidian event
	// 使用示例
	//const str = "2023-03-27";
	//const utcStr = localDateStringToUTCDateString(str);
	//console.log(dateStr); // 输出 2023-03-27
	localDateStringToUTCDateString(localDateString: string) {
		try {
			if (localDateString === null) {
				return null;
			}
			localDateString = localDateString + "T08:00";
			let localDateObj = new Date(localDateString);
			let ISOString = localDateObj.toISOString();
			let utcDateString = ISOString.slice(0, 10);
			return utcDateString;
		} catch (error) {
			console.error(
				`Error extracting date from string '${localDateString}': ${error}`,
			);
			return null;
		}
	}

	isMarkdownTask(str: string): boolean {
		const taskRegex = /^\s*-\s+\[([x ])\]/;
		return taskRegex.test(str);
	}

	addTodoistTag(str: string): string {
		return str + ` ${this.plugin.settings.todoistTag}`;
	}

	removeTodoistTag(str: string): string {
		const tag = escapeRegex(this.plugin.settings.todoistTag);
		return str.replace(new RegExp(`\\s*${tag}`, "i"), "");
	}

	getObsidianUrlFromFilepath(filepath: string): string {
		const url = encodeURI(
			`obsidian://open?vault=${this.app.vault.getName()}&file=${filepath}`,
		);
		const obsidianUrl = `[${filepath}](${url})`;
		return obsidianUrl;
	}

	addTodoistLink(linetext: string, todoistLink: string): string {
		const tagPattern = escapeRegex(this.plugin.settings.todoistTag);
		const tagRegex = new RegExp(tagPattern, "gi");
		if (tagRegex.test(linetext)) {
			return linetext.replace(
				new RegExp(tagPattern, "g"),
				todoistLink + " " + "$&",
			);
		}
		// No tag present (removeTagAfterSync mode) - insert before ID metadata
		return linetext.replace(/(%%\[todoist_id::)/, todoistLink + " $1");
	}

	hasTodoistLink(lineText: string): boolean {
		return REGEX.TODOIST_LINK.test(lineText);
	}
}
