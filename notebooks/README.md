# Notebooks

The detection logic was developed in these notebooks on Google Colab with a GPU runtime, reading inputs from a mounted Google Drive. They are kept for reference. The code that runs on the device is `pipeline/inference.py`.

| Notebook | What it is |
| --- | --- |
| `Inference_Script.ipynb` | The scenario tracker (run `scenario_tracker_v1_fix6`): YOLO detection, BoT-SORT tracking, vest-to-person association, calibrated person-vehicle proximity and event episodes. `pipeline/inference.py` is a port of this notebook with the Drive paths turned into command-line options and the Colab-only lines removed. |
| `Path_Segmentation_Script.ipynb` | Builds a pathway mask and overlay from a LabelMe polygon annotation on a still frame. `pipeline/inference.py` runs the same code once per run when `--pathway-annotation` is given. |
| `original_tracker_colab.ipynb` | An earlier copy of `Inference_Script.ipynb` (run `scenario_tracker_v1_fix5`, T4 GPU), previously named `Untitled0 (1).ipynb`. Apart from the input video and run name the code is the same. |

The notebooks need Colab (`google.colab.drive`, `cv2_imshow`) and do not run locally as they are.
